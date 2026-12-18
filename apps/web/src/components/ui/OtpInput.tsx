import {
  useEffect,
  useRef,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { cn } from "../../lib/utils";
import { controlClassName } from "./control";

export interface OtpInputProps {
  value: string;
  onChange: (value: string) => void;
  onComplete?: (value: string) => void;
  length?: number; // default 6
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  "aria-label"?: string;
  className?: string;
}

function digitsOnly(input: string): string {
  return input.replace(/\D/g, "");
}

export function OtpInput({
  value,
  onChange,
  onComplete,
  length = 6,
  disabled = false,
  invalid = false,
  autoFocus = false,
  id,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-label": ariaLabel = "Six-digit authentication code",
  className,
}: OtpInputProps) {
  const code = digitsOnly(value).slice(0, Math.max(0, length));
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  const activeIndexRef = useRef(0);
  const previousCodeRef = useRef(code);
  const completedRef = useRef<string | null>(null);
  const isInvalid = Boolean(invalid || ariaInvalid);

  useEffect(() => {
    const previous = previousCodeRef.current;
    previousCodeRef.current = code;

    if (code.length < length) {
      completedRef.current = null;
      return;
    }

    if (code !== previous) {
      if (completedRef.current !== code) completedRef.current = null;
      if (!disabled && completedRef.current !== code) {
        completedRef.current = code;
        onComplete?.(code);
      }
    }
  }, [code, length, disabled, onComplete]);

  useEffect(() => {
    if (!autoFocus || disabled) return;
    if (code.length === 0) inputsRef.current[0]?.focus();
  }, [autoFocus, disabled, code]);

  function focusInput(index: number) {
    const bounded = Math.min(Math.max(0, index), Math.max(0, length - 1));
    inputsRef.current[bounded]?.focus();
  }

  function writeDigits(startIndex: number, digits: string) {
    if (disabled || digits.length === 0) return;

    const chars = Array.from({ length }, (_, index) => code[index] ?? "");
    // The value is a contiguous prefix; typing or pasting from an empty slot
    // beyond it appends at the first empty slot instead of creating a gap.
    const safeStart = Math.min(
      Math.max(0, startIndex),
      code.length < length ? code.length : Math.max(0, length - 1),
    );
    const chunk = digits.slice(0, length - safeStart);
    if (chunk.length === 0) return;

    for (let offset = 0; offset < chunk.length; offset += 1) {
      const digit = chunk[offset];
      if (digit) chars[safeStart + offset] = digit;
    }

    const nextCode = chars.join("").slice(0, length);
    if (nextCode !== code) onChange(nextCode);

    const nextEmpty = chars.findIndex(
      (digit, index) => index > safeStart && digit === "",
    );
    const focusIndex =
      nextEmpty !== -1
        ? nextEmpty
        : Math.min(safeStart + chunk.length, length - 1);
    focusInput(focusIndex);
  }

  function clearAt(index: number) {
    if (disabled || index < 0 || index >= length) return;
    if (!code[index]) return;
    // Only a contiguous digit prefix is representable, so clearing a slot
    // also clears every slot after it rather than shifting digits left.
    const nextCode = code.slice(0, index);
    onChange(nextCode);
    focusInput(index);
  }

  function handleChange(index: number, event: ChangeEvent<HTMLInputElement>) {
    if (disabled) return;

    const raw = event.currentTarget.value;
    if (raw === "") {
      clearAt(index);
      return;
    }

    const digits = digitsOnly(raw);
    if (digits.length === 0) {
      event.currentTarget.value = code[index] ?? "";
      return;
    }

    const start = digits.length >= length ? 0 : index;
    writeDigits(start, digits);
  }

  function handleKeyDown(
    index: number,
    event: KeyboardEvent<HTMLInputElement>,
  ) {
    if (disabled) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    const { key } = event;

    if (/^[0-9]$/.test(key)) {
      event.preventDefault();
      writeDigits(index, key);
      return;
    }

    if (key === "Backspace") {
      event.preventDefault();
      if (code[index]) {
        clearAt(index);
      } else if (index > 0) {
        clearAt(index - 1);
        focusInput(index - 1);
      }
      return;
    }

    if (key === "Delete") {
      event.preventDefault();
      clearAt(index);
      return;
    }

    if (key === "ArrowLeft") {
      event.preventDefault();
      focusInput(index - 1);
      return;
    }

    if (key === "ArrowRight") {
      event.preventDefault();
      focusInput(index + 1);
      return;
    }

    if (key === "Home") {
      event.preventDefault();
      focusInput(0);
      return;
    }

    if (key === "End") {
      event.preventDefault();
      focusInput(length - 1);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    if (disabled) return;
    event.preventDefault();

    const pasted = event.clipboardData?.getData("text") ?? "";
    const digits = digitsOnly(pasted);
    if (digits.length === 0) return;

    const activeElement =
      typeof document !== "undefined" ? document.activeElement : null;
    let focusedIndex = activeIndexRef.current;
    for (let index = 0; index < length; index += 1) {
      if (inputsRef.current[index] === activeElement) {
        focusedIndex = index;
        break;
      }
    }

    const start = digits.length >= length ? 0 : focusedIndex;
    writeDigits(start, digits);
  }

  if (length <= 0) {
    return <div role="group" aria-label={ariaLabel} className={className} />;
  }

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn("grid gap-2", className)}
      style={{ gridTemplateColumns: `repeat(${length}, minmax(0, 1fr))` }}
      onPaste={handlePaste}
    >
      {Array.from({ length }, (_, index) => (
        <input
          key={index}
          ref={(element) => {
            inputsRef.current[index] = element;
          }}
          id={index === 0 ? id : undefined}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={1}
          value={code[index] ?? ""}
          disabled={disabled}
          autoComplete={index === 0 ? "one-time-code" : "off"}
          autoFocus={autoFocus && !disabled && index === 0}
          aria-label={`Digit ${index + 1} of ${length}`}
          aria-describedby={ariaDescribedBy}
          aria-invalid={isInvalid || undefined}
          className={controlClassName(
            isInvalid,
            "h-12 w-full min-w-0 px-0 text-center text-lg font-semibold",
          )}
          onChange={(event) => handleChange(index, event)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onFocus={() => {
            activeIndexRef.current = index;
          }}
        />
      ))}
    </div>
  );
}
