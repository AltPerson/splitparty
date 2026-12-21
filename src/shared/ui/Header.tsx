import type { ReactNode } from 'react'

export function Header({ room = false, actions }: { room?: boolean; actions?: ReactNode }) {
  return <header className={`topbar${room ? ' room-topbar' : ''}`}>
    <div className="topbar-inner">
      <a href="/" className="brand"><img src="/brand/splitparty-mark.svg" alt="" width="32" height="32" /> <span>SplitParty</span></a>
      {actions}
    </div>
  </header>
}
