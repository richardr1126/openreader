import { floatingPane, usePresence } from '@openreader/ui';
import { ProgressCard } from './ProgressCard';

interface ProgressPopupProps {
  isOpen: boolean;
  progress: number | null;
  operationLabel?: string;
  estimatedTimeRemaining?: string;
  /** Omit for work that cannot be canceled from the popup. */
  onCancel?: () => void;
  statusMessage?: string;
  operationType?: 'sync' | 'load' | 'library' | 'audiobook';
  cancelText?: string;
  onClick?: () => void;
  currentChapter?: string;
  totalChapters?: number;
  completedChapters?: number;
}

export function ProgressPopup({
  isOpen,
  progress,
  estimatedTimeRemaining,
  onCancel,
  statusMessage,
  operationType,
  operationLabel,
  cancelText = 'Cancel',
  onClick,
  currentChapter,
  completedChapters
}: ProgressPopupProps) {
  const { mounted, presenceProps } = usePresence(isOpen);
  if (!mounted) return null;
  return (
      <div
        {...presenceProps}
        className="fixed inset-x-safe top-[calc(env(safe-area-inset-top,0px)+0.5rem)] z-60 pointer-events-none px-4 transition-[opacity,translate,filter] duration-slow ease-standard starting:-translate-y-4 starting:opacity-0 starting:blur-xs data-[closing]:-translate-y-4 data-[closing]:opacity-0 data-[closing]:duration-base"
      >
        <div className="w-full max-w-md mx-auto">
          <div 
            className={`pointer-events-auto ${floatingPane} ${
              onClick ? 'cursor-pointer' : ''
            }`}
            onClick={onClick}
          >
            <ProgressCard
              progress={progress}
              estimatedTimeRemaining={estimatedTimeRemaining}
              onCancel={onCancel ? (e) => {
                e?.stopPropagation();
                onCancel();
              } : undefined}
              operationType={operationType}
              operationLabel={operationLabel}
              cancelText={cancelText}
              currentChapter={currentChapter}
              completedChapters={completedChapters}
              statusMessage={statusMessage}
            />
          </div>
        </div>
      </div>
  );
}
