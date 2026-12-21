export function ListSkeleton({ label }: { label?: string }) {
  return <div className="surface expense-loading" role={label ? 'status' : undefined} aria-label={label}>
    <div className="skeleton" aria-hidden="true"><span /><span /><span /></div>
  </div>
}
