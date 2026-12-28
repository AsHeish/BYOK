import { useEffect, useState, type ButtonHTMLAttributes } from "react";

interface ConfirmButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  confirmLabel: string;
  onConfirm: () => void;
}

const CONFIRM_TIME_MS = 4000;

// Asks for a second click, so that one slip cannot delete anything.
export function ConfirmButton({ confirmLabel, onConfirm, children, className = "", ...props }: ConfirmButtonProps) {
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (!asking) return;
    const timer = window.setTimeout(() => setAsking(false), CONFIRM_TIME_MS);
    return () => window.clearTimeout(timer);
  }, [asking]);

  return (
    <button
      type="button"
      {...props}
      {...(asking ? { "aria-label": confirmLabel, title: confirmLabel } : {})}
      className={`${className} ${asking ? "is-asking" : ""}`}
      onBlur={() => setAsking(false)}
      onClick={() => {
        setAsking(!asking);
        if (asking) onConfirm();
      }}
    >
      {asking ? confirmLabel : children}
    </button>
  );
}
