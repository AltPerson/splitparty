import { useCopy } from '../../localization/language'
import { Component, lazy, Suspense } from 'react'
import type { ReactNode, Ref } from 'react'

const Symbol = lazy(async () => ({ default: (await import('qrcode.react')).QRCodeSVG }))

class QrFallback extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

export function ShareQr({ url, recovery = false, connect = false, symbolRef }: {
  url: string; recovery?: boolean; connect?: boolean; symbolRef?: Ref<SVGSVGElement>
}) {
  const copy = useCopy()
  const unavailable = <p className="muted" role="status">{copy('QR-код недоступний. Можеш скопіювати посилання.', 'QR code unavailable. You can copy the link.')}</p>
  return <div className="share-qr">
    {new TextEncoder().encode(url).length > 2_331 ? unavailable :
      <QrFallback fallback={unavailable}>
        <Suspense fallback={<p role="status" className="muted">{copy("Готуємо QR-код…", "Preparing QR code…")}</p>}>
          <Symbol ref={symbolRef} value={url} title={connect ? copy("QR-код підключення пристрою", "Device connection QR code") :
            recovery ? copy("QR-код перенесення доступу", "Access transfer QR code") : copy("QR-код запрошення", "Invitation QR code")}
            size={224} marginSize={4} level="M" bgColor="#fff" fgColor="#000" />
          {!recovery && <p className="muted">{copy("Відскануй, щоб відкрити запрошення.", "Scan to open the invitation.")}</p>}
        </Suspense>
      </QrFallback>}
  </div>
}
