import { useEffect, useId, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { LABEL_MAX } from "./model.ts";
import { W } from "./words.ts";

/** A label for one row. Local to this device. Exports need explicit opt-in. */
export function LabelSheet({
  open,
  index,
  title,
  initial,
  legacy,
  onSave,
  onClose,
}: {
  open: boolean;
  index: string;
  title: string;
  initial: string;
  legacy: string | undefined;
  onSave: (text: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const field = useId();
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (open) {
      setText(initial);
      setError(null);
      setPreview(false);
    }
  }, [open, initial, index]);
  const submit = async (value: string) => {
    if (saving) return;
    setSaving(true);
    setError(await onSave(value));
    setSaving(false);
  };
  return (
    <Sheet open={open} onClose={onClose} label={`${W.labelTitle} ${index}`} title={W.labelTitle} meta={`#${index}`} heading={title} testId="s15-label-sheet">
      <form
        className="s15-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(text);
        }}
      >
        <div className="s15-field">
          <label htmlFor={field} className="os-t-label">
            {W.labelField}
          </label>
          <input
            id={field}
            ref={input}
            className="s15-input os-t-body"
            type="text"
            value={text}
            maxLength={LABEL_MAX}
            autoComplete="off"
            enterKeyHint="done"
            onChange={(e) => setText(e.target.value)}
            data-testid="s15-label-input"
          />
          <p className="os-t-caption os-faint">{W.labelHint}</p>
          {legacy ? (
            preview ? (
              <div className="s15-legacy">
                <p className="os-t-caption">This earlier label was shared across accounts on this device. Check that it belongs here.</p>
                <p className="os-t-body"><bdi>{legacy}</bdi></p>
                <Button small type="button" disabled={saving} onClick={() => { setText(legacy); input.current?.focus(); }} testId="s15-label-copy">
                  Use this label
                </Button>
              </div>
            ) : (
              <Button small type="button" disabled={saving} onClick={() => setPreview(true)} testId="s15-label-preview">Review earlier label</Button>
            )
          ) : null}
          {error ? <p role="alert" className="os-t-caption" data-testid="s15-label-error">{error}</p> : null}
        </div>
        <div className="s15-form__row">
          <Button tone="primary" type="submit" disabled={saving} testId="s15-label-save">
            {W.save}
          </Button>
          {initial ? (
            <Button tone="secondary" type="button" disabled={saving} onClick={() => void submit("")} testId="s15-label-remove">
              {W.remove}
            </Button>
          ) : (
            <Button tone="secondary" type="button" onClick={onClose} testId="s15-label-cancel">
              {W.cancel}
            </Button>
          )}
        </div>
      </form>
    </Sheet>
  );
}
