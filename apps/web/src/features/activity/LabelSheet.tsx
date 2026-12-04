import { useEffect, useId, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { LABEL_MAX } from "./model.ts";
import { W } from "./words.ts";

/** A label for one row. Kept on this device and written into the exports. */
export function LabelSheet({
  open,
  index,
  title,
  initial,
  onSave,
  onClose,
}: {
  open: boolean;
  index: string;
  title: string;
  initial: string;
  onSave: (text: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(initial);
  const field = useId();
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (open) setText(initial);
  }, [open, initial]);
  return (
    <Sheet open={open} onClose={onClose} label={`${W.labelTitle} ${index}`} title={W.labelTitle} meta={`#${index}`} heading={title} testId="s15-label-sheet">
      <form
        className="s15-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(text);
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
        </div>
        <div className="s15-form__row">
          <Button tone="primary" type="submit" testId="s15-label-save">
            {W.save}
          </Button>
          {initial ? (
            <Button tone="secondary" onClick={() => onSave("")} testId="s15-label-remove">
              {W.remove}
            </Button>
          ) : (
            <Button tone="secondary" onClick={onClose} testId="s15-label-cancel">
              {W.cancel}
            </Button>
          )}
        </div>
      </form>
    </Sheet>
  );
}
