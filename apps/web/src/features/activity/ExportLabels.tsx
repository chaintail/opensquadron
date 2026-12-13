type Props = {
  id: "s15-export-labels" | "s15-export-payment-labels" | "s15-range-labels";
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
};

/** Controlled by one report. Never read from settings, browser restoration or storage. */
export function ExportLabels({ id, checked, disabled, onChange }: Props) {
  const payments = id === "s15-export-payment-labels";
  const note = payments ? "s15-export-labels-note" : id + "-note";
  const label = payments ? "Include labels in payments" : "Include local labels";
  return (
    <label className="s15-export-labels os-t-caption">
      <input type="checkbox" data-testid={id} aria-label={label} aria-describedby={note} autoComplete="off"
        checked={checked} disabled={disabled} onChange={e => onChange(e.currentTarget.checked)} />
      <span>{label}</span>
      {payments ? null : <span id={note} className="s15-export-note">Public keys and chain data remain.</span>}
    </label>
  );
}
