import React, { useEffect, useRef } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';

interface ConfirmationModalProps {
  isOpen: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: string;
  icon?: unknown;
  onConfirm: () => void;
  onClose: () => void;
}

export const ConfirmationModal: React.FC<ConfirmationModalProps> = ({
  isOpen, title, description, confirmLabel, cancelLabel = 'Cancel', onConfirm, onClose,
}) => {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(isOpen);
  useEffect(() => {
    if (!isOpen) return;
    // Capture + stopPropagation: Escape closes only this top dialog,
    // not the panel underneath (Group info / Settings) too.
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); };
  }, [isOpen, onClose]);
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 tc-modal-backdrop" onClick={onClose} role="presentation">
      <div ref={trapRef} tabIndex={-1} className="tc-modal-panel w-full max-w-sm overflow-y-auto overscroll-contain bg-[#17212B] rounded-2xl shadow-2xl p-5 text-white"
        onClick={(e) => e.stopPropagation()} role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title" className="text-[17px] font-semibold">{title}</h2>
        <p className="text-[15px] text-[#8B9BAB] mt-2 leading-relaxed">{description}</p>
        <div className="flex flex-wrap items-center justify-end gap-2 mt-5">
          <button ref={cancelRef} data-autofocus type="button" onClick={onClose}
            className="min-h-11 px-4 py-2.5 rounded-full text-[15px] font-medium text-[#6AB3F3] hover:bg-[#202B36] cursor-pointer max-w-full truncate">{cancelLabel}</button>
          <button type="button" onClick={() => { onConfirm(); onClose(); }}
            className="min-h-11 px-4 py-2.5 rounded-full text-[15px] font-medium text-rose-400 hover:bg-rose-950/40 cursor-pointer max-w-full truncate">{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
};
