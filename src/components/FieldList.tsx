import type { ReactNode } from 'react';

/**
 * A settings card's `label / value` list: a `<dl>` whose rows are spaced by `.field-list` in
 * theme.css (every row after the first), so no row carries its own margin.
 */
export function FieldList({ className, children }: { className?: string; children: ReactNode }) {
  return <dl className={className ? `field-list ${className}` : 'field-list'}>{children}</dl>;
}

/** One row of a `FieldList`: a muted uppercase label over its value; `mono` for ids and keys. */
export function FieldRow({ label, mono, children }: { label: ReactNode; mono?: boolean; children: ReactNode }) {
  return (
    <div>
      <dt className="field-label text-muted">{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  );
}
