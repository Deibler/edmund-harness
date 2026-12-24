import { cn } from "@/lib/utils";
import { useId } from "react";

export const CODE_LENGTH = 9;
const GROUP = 3;
const touch = matchMedia("(pointer: coarse)");

/** As it was issued: case, spaces and dashes do not matter. */
export const cleanCode = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, CODE_LENGTH);

/**
 * One text field drawn as nine places in threes. Being one field, pasting, a
 * phone's own code suggestion and a screen reader all work as they should. On a
 * phone the places stand lower than the field until it is written in
 * (styles/liquid.css), and pressing them begins that.
 */
export function CodeField({
  value,
  onChange,
  invalid,
  describedBy,
}: {
  value: string;
  onChange: (code: string) => void;
  invalid: boolean;
  describedBy: string;
}) {
  const id = useId();
  return (
    <div className="code-field" data-drop data-invalid={invalid || undefined}>
      <input
        id={id}
        aria-label="The code Edmund texted you, nine letters and numbers"
        value={value}
        onChange={(e) => onChange(cleanCode(e.target.value))}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        // biome-ignore lint/a11y/noAutofocus: the page is this one field. A phone's keyboard waits to be asked.
        autoFocus={!touch.matches}
      />
      <label htmlFor={id} aria-hidden="true" className="code-places">
        {Array.from({ length: CODE_LENGTH }, (_, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the places are fixed
            key={i}
            data-next={i === value.length || undefined}
            className={cn(i % GROUP === 0 && i > 0 && "ml-[4.5%]")}
          >
            {value[i] ? <b key={value[i]}>{value[i]}</b> : <i />}
          </span>
        ))}
      </label>
    </div>
  );
}
