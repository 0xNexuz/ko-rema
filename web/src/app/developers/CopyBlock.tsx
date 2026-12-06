"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

/** A code snippet in a ruled box with a copy button. */
export function CopyBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="box relative min-w-0 bg-ink text-paper">
      <div className="flex items-center justify-between border-b-[1.5px] border-paper/20 px-3.5 py-2">
        <span className="label text-paper/70">{label}</span>
        <button
          onClick={copy}
          className="label inline-flex items-center gap-1.5 text-paper/80 transition-colors hover:text-coin"
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-3 font-mono text-[12px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}
