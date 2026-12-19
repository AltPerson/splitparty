"""Run the two independent halves of CI on the Linux quality runner."""
import asyncio
import ctypes
import os
from pathlib import Path
import signal
import socket
import sys
import tempfile
import time

CHILDREN = Path("/proc/thread-self/children")


async def check(label, *command, timeout=None, env=None, evidence=()):
    print(f"Starting {label}", flush=True)
    start = time.monotonic()
    # Keep output from concurrent tools together, including diagnostics on failure.
    with tempfile.TemporaryFile() as log:
        process = await asyncio.create_subprocess_exec(
            *command, env=env, stdout=log, stderr=asyncio.subprocess.STDOUT
        )
        try:
            status = await asyncio.wait_for(process.wait(), timeout)
        except TimeoutError:
            raise RuntimeError(f"{label} exceeded {timeout}s") from None
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
            print(f"::group::{label} ({time.monotonic() - start:.1f}s)", flush=True)
            log.seek(0)
            output = log.read()
            sys.stdout.buffer.write(output)
            print("::endgroup::", flush=True)
        if status != 0:
            raise RuntimeError(f"{label} exited with {status}")
        if not output.strip() or any(marker not in output for marker in evidence):
            raise RuntimeError(f"{label} missing result")


def reap_detached():
    # The visual supervisor waits for its whole process group to disappear.
    # Reap adopted zombies promptly. Direct checks share our group and belong to asyncio.
    for pid in map(int, CHILDREN.read_text().split()):
        try:
            if os.getpgid(pid) != os.getpgrp():
                os.waitpid(pid, os.WNOHANG)
        except (ProcessLookupError, ChildProcessError):
            continue


async def browser_smoke():
    await check("Chromium setup", "bash", "-ec",
                "node node_modules/playwright-core/cli.js install --only-shell chromium && echo Installed",
                timeout=90, evidence=(b"Installed",))
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGCHLD, reap_detached)
    try:
        await check("Browser smoke", "node", "test/visual/run.mjs", "api-expense-smoke",
                    timeout=90, env=dict(os.environ, SPLITPARTY_PLAYWRIGHT_PACKAGE="playwright-core"),
                    evidence=(b"PASS api-expense-smoke.playwright.js",))
    finally:
        loop.remove_signal_handler(signal.SIGCHLD)


async def build_and_smoke():
    await check("Typecheck", "npm", "run", "typecheck")
    await check("Lint", "npm", "run", "lint")
    await check("Unit tests", "npm", "test", evidence=(b"Test Files", b"Tests", b" passed"))
    build = b"built in "
    await check("Build", "npm", "run", "build", evidence=(build,))
    smoke = b"Worker HTTP smoke passed"
    await check("Worker HTTP", "bash", "scripts/smoke-worker.sh", timeout=120, evidence=(smoke,))
    if os.environ.get("GITHUB_EVENT_NAME") == "pull_request":
        await browser_smoke()
    # Both builds replace dist. The public build and smoke share one deadline.
    await check("Public build and invitations", "bash", "-ec",
                "npm run build && bash scripts/smoke-worker.sh --public", timeout=120,
                evidence=(build, b"Public invitation preview smoke passed", smoke),
                env=dict(os.environ, CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH="wrangler.public.example.jsonc",
                         SPLITPARTY_PUBLIC_ORIGIN="https://app.splitparty.workers.dev"))


async def identity():
    runner = "test/identity/run.mjs"
    await check("D1 HTTP/HTTPS", "node", runner, timeout=180,
                evidence=(b"Identity D1 integration passed:",))
    await check("D1 credentials", "node", runner, "--credential-cleanup-only", timeout=120,
                evidence=(b"Credential cleanup D1 evidence",))
    await check("D1 guest retention", "node", runner, "--guest-retention-only", timeout=120,
                evidence=(b"Guest retention local D1 evidence",))


async def quality():
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    await asyncio.gather(build_and_smoke(), identity())


def reap_descendants():
    # Wrangler starts a separate session. Killing a shell process group misses it.
    # Adopted children cannot reuse a PID until we reap them.
    while pids := CHILDREN.read_text().split():
        for pid in map(int, pids):
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)


def main():
    # A kernel can support child adoption without exposing the adopted PIDs.
    try:
        CHILDREN.read_text()
    except OSError as error:
        raise RuntimeError(
            f"Detached process cleanup requires read access to {CHILDREN}. "
            "Run the checks separately as described in test/README.md."
        ) from error

    for port in (4173, 8793, 8794, 8797, 8798):
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
            except OSError as error:
                raise RuntimeError(f"Unavailable local port {port}") from error

    # Linux PR_SET_CHILD_SUBREAPER makes orphaned grandchildren ours to clean up.
    pr_set_child_subreaper = 36
    if ctypes.CDLL(None).prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        raise RuntimeError("Cannot supervise detached children")
    with tempfile.TemporaryDirectory(prefix="splitparty-quality-") as temp:
        os.environ["TMPDIR"] = temp
        try:
            asyncio.run(quality())
        finally:
            reap_descendants()


if __name__ == "__main__":
    main()
