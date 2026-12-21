import type { ReactNode } from 'react'

export function Empty({ image, title, children }: { image: string; title: string; children?: ReactNode }) {
  return <div className="surface empty"><img src={image} alt="" width="360" height="220" /><h2>{title}</h2>{children}</div>
}
