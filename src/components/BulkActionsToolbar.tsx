import React from 'react';
import { Bot, Send, Mail, UserCheck, Sparkles, Trash2, Tag, Phone, ArrowUpRight, ChevronDown, FolderOpen, AlertTriangle } from 'lucide-react';

interface BulkActionsToolbarProps {
  selectedCount: number;
  isUpdatingStage?: boolean;
  onBulkAssign: () => void;
  onBulkMoveStage: () => void;
  onBulkEnrich: () => void;
  onBulkDelete: () => void;
  onBulkAICall: () => void;
  onBulkSMS: () => void;
  onBulkEmail: () => void;
  onBulkTag: () => void;
  onBulkManualCall: () => void;
  onBulkManualMultiDial: () => void;
  onBulkArchive: () => void;
  onBulkFailSms?: () => void;
  onBulkChangeStage: () => void;
  onBulkAddToCampaign: () => void;
  isBulkSmsRunning?: boolean;
}

interface ActionBtnProps {
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  color?: string;
  danger?: boolean;
  disabled?: boolean;
}

const DropdownActionBtn: React.FC<ActionBtnProps> = ({
  onClick,
  icon,
  label,
  color = 'text-[var(--on-surface-variant)] hover:text-[var(--on-surface)]',
  danger,
  disabled,
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={`
      text-xs font-semibold flex items-center gap-2 px-3 py-2 rounded-md transition-colors w-full text-left
      disabled:opacity-50 disabled:cursor-not-allowed
      ${danger
        ? 'text-[var(--error)] hover:text-rose-300 hover:bg-rose-900/30'
        : `${color} hover:bg-slate-700/60`}
    `}
  >
    {icon}
    {label}
  </button>
);

const ActionBtn: React.FC<ActionBtnProps> = ({
  onClick,
  icon,
  label,
  color = 'text-[var(--on-surface-variant)] hover:text-[var(--on-surface)]',
  danger,
  disabled,
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={`
      text-xs font-semibold flex items-center gap-1 px-2 py-1 rounded-md transition-colors
      disabled:opacity-50 disabled:cursor-not-allowed
      ${danger
        ? 'text-[var(--error)] hover:text-rose-300 hover:bg-rose-900/30'
        : `${color} hover:bg-slate-700/60`}
    `}
  >
    {icon}
    {label}
  </button>
);

export const BulkActionsToolbar: React.FC<BulkActionsToolbarProps> = ({
  selectedCount,
  isUpdatingStage = false,
  onBulkAssign,
  onBulkMoveStage,
  onBulkEnrich,
  onBulkDelete,
  onBulkAICall,
  onBulkSMS,
  onBulkEmail,
  onBulkTag,
  onBulkManualCall,
  onBulkManualMultiDial,
  onBulkArchive,
  onBulkFailSms,
  onBulkChangeStage,
  onBulkAddToCampaign,
  isBulkSmsRunning = false,
}) => {
  const [showDropdown, setShowDropdown] = React.useState(false);
  const dropdownRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!showDropdown) return;
    const handleOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowDropdown(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [showDropdown]);

  if (selectedCount === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1 bg-indigo-950/60 border border-[rgba(139,92,246,0.2)] px-3 py-2 rounded-lg mb-3 relative">
      {/* Selection count badge */}
      <span className="text-xs font-bold text-[var(--secondary)] font-mono bg-indigo-800/50 px-2 py-0.5 rounded-full mr-1">
        {selectedCount} selected
      </span>

      <div className="h-5 w-px bg-indigo-500/30 mx-0.5" />

      {/* Organization */}
      <ActionBtn onClick={onBulkAssign}    icon={<UserCheck   className="w-3 h-3" />} label="Assign"      color="text-[var(--tertiary-fixed-dim)] hover:text-sky-300" />
      <ActionBtn
        onClick={onBulkMoveStage}
        disabled={isUpdatingStage}
        icon={<ArrowUpRight className="w-3 h-3" />}
        label={isUpdatingStage ? 'Updating...' : 'Advance Stage'}
        color="text-[var(--hud-amber)] hover:text-amber-300"
      />
      <ActionBtn onClick={onBulkTag}       icon={<Tag         className="w-3 h-3" />} label="Tag"         color="text-teal-400 hover:text-teal-300" />
      <ActionBtn onClick={onBulkEnrich}    icon={<Sparkles    className="w-3 h-3" />} label="Enrich AI"   color="text-[var(--secondary)] hover:text-purple-200" />

      <div className="h-5 w-px bg-indigo-500/30 mx-0.5" />

      {/* Outreach */}
      <ActionBtn onClick={onBulkAICall}    icon={<Bot   className="w-3 h-3" />} label="AI Call"    color="text-[var(--secondary)] hover:text-indigo-200" />
      <ActionBtn onClick={onBulkManualCall} icon={<Phone className="w-3 h-3" />} label="Manual Call" color="text-rose-300 hover:text-rose-200" />
      {selectedCount > 1 && (
        <ActionBtn onClick={onBulkManualMultiDial} icon={<Phone className="w-3 h-3" />} label="Multi-Dial" color="text-rose-400 hover:text-rose-300 font-bold" />
      )}
      <ActionBtn
        onClick={onBulkSMS}
        disabled={isBulkSmsRunning}
        icon={<Send className="w-3 h-3" />}
        label={isBulkSmsRunning ? 'SMS Running...' : 'Bulk SMS'}
        color="text-[var(--primary-fixed-dim)] hover:text-emerald-200"
      />
      <ActionBtn
        onClick={onBulkEmail}
        icon={<Mail className="w-3 h-3" />}
        label="Bulk Email"
        color="text-sky-300 hover:text-sky-200"
      />

      <div className="h-5 w-px bg-indigo-500/30 mx-0.5" />
      
      {/* Dropdown Actions */}
      <div className="relative" ref={dropdownRef}>
        <button
          type="button"
          onClick={() => setShowDropdown((prev) => !prev)}
          aria-expanded={showDropdown}
          className="text-xs font-semibold flex items-center gap-1 px-2 py-1 rounded-md transition-colors text-[var(--on-surface-variant)] hover:bg-slate-700/60"
        >
          {isUpdatingStage ? 'Updating...' : 'More Actions'} <ChevronDown className="w-3 h-3" />
        </button>
        {showDropdown && (
          <div className="absolute top-full right-0 mt-1 bg-slate-900 border border-slate-700 rounded-lg shadow-xl w-48 z-50 p-1">
            <DropdownActionBtn
              disabled={isUpdatingStage}
              onClick={() => {
                setShowDropdown(false);
                onBulkArchive();
              }}
              icon={<Trash2 className="w-3.5 h-3.5" />}
              label={isUpdatingStage ? 'Archiving...' : 'Archive'}
              color="text-amber-400"
            />
            {onBulkFailSms && (
              <DropdownActionBtn
                disabled={isUpdatingStage}
                onClick={() => {
                  setShowDropdown(false);
                  onBulkFailSms();
                }}
                icon={<AlertTriangle className="w-3.5 h-3.5" />}
                label={isUpdatingStage ? 'Updating...' : 'Fail SMS'}
                color="text-rose-400"
              />
            )}
            <DropdownActionBtn
              disabled={isUpdatingStage}
              onClick={() => {
                setShowDropdown(false);
                onBulkChangeStage();
              }}
              icon={<ArrowUpRight className="w-3.5 h-3.5" />}
              label="Change Stage"
            />
            <DropdownActionBtn
              onClick={() => {
                setShowDropdown(false);
                onBulkAddToCampaign();
              }}
              icon={<FolderOpen className="w-3.5 h-3.5" />}
              label="Add to Campaign"
            />
          </div>
        )}
      </div>

      <div className="h-5 w-px bg-indigo-500/30 mx-0.5" />

      {/* Danger */}
      <ActionBtn onClick={onBulkDelete} icon={<Trash2 className="w-3 h-3" />} label="Delete" danger />

      {/* SMS/Email gap reminder */}
      <span className="ml-auto text-xs text-[var(--outline)] hidden xl:block">SMS &amp; Email send with 5-min gap</span>
    </div>
  );
};
