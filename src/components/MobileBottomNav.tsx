/**
 * Mobile bottom navigation (MCA-056, Sprint 7 Batch A).
 *
 * One-handed, thumb-reach navigation for narrow viewports: the five
 * actions an operator needs on a phone (Dashboard, Leads, Inbox,
 * Dialer, More). "More" opens the full sidebar as a drawer so every
 * desktop route stays reachable; nothing is mobile-only or hidden
 * behind a fake native shell. Targets are >= 56px tall, the bar
 * respects the device safe area, and the active destination is
 * exposed with aria-current — not colour alone.
 */
import React from 'react';
import type { NavigationItem } from './Sidebar';

interface MobileBottomNavProps {
  currentTab: NavigationItem;
  onNavigate: (tab: NavigationItem) => void;
  onOpenDialer: () => void;
  onOpenMenu: () => void;
  menuOpen: boolean;
  smsCount?: number;
  approvalsCount?: number;
}

interface ItemProps {
  label: string;
  icon: string;
  active?: boolean;
  badge?: number;
  ariaLabel?: string;
  expanded?: boolean;
  onClick: () => void;
}

const Item: React.FC<ItemProps> = ({
  label,
  icon,
  active = false,
  badge = 0,
  ariaLabel,
  expanded,
  onClick,
}) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active ? 'page' : undefined}
    aria-label={ariaLabel || label}
    aria-expanded={expanded}
    className={`relative flex min-h-[56px] flex-1 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[11px] font-semibold ${
      active ? 'text-mca-neonGreen' : 'text-slate-300'
    }`}
  >
    <i className={`fa-solid ${icon} text-base`} aria-hidden="true"></i>
    <span>{label}</span>
    {active && (
      <span
        aria-hidden="true"
        className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-mca-neonGreen"
      />
    )}
    {badge > 0 && (
      <span className="absolute right-1/2 top-1 translate-x-6 rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
        {badge > 99 ? '99+' : badge}
      </span>
    )}
  </button>
);

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  currentTab,
  onNavigate,
  onOpenDialer,
  onOpenMenu,
  menuOpen,
  smsCount = 0,
  approvalsCount = 0,
}) => (
  <nav
    aria-label="Primary (mobile)"
    className="mca-safe-bottom fixed inset-x-0 bottom-0 z-40 flex border-t border-mca-border bg-mca-surface/95 backdrop-blur md:hidden"
  >
    <Item
      label="Home"
      icon="fa-gauge-high"
      active={currentTab === 'dashboard' || currentTab === 'command_center'}
      onClick={() => onNavigate('dashboard')}
    />
    <Item
      label="Leads"
      icon="fa-user-plus"
      active={currentTab === 'leads'}
      onClick={() => onNavigate('leads')}
    />
    <Item
      label="Inbox"
      icon="fa-comment-sms"
      active={currentTab === 'sms'}
      badge={smsCount}
      ariaLabel={smsCount > 0 ? `Inbox, ${smsCount} unread` : 'Inbox'}
      onClick={() => onNavigate('sms')}
    />
    <Item label="Dialer" icon="fa-phone" onClick={onOpenDialer} />
    <Item
      label="More"
      icon="fa-bars"
      badge={approvalsCount}
      ariaLabel={
        approvalsCount > 0
          ? `More navigation, ${approvalsCount} approvals pending`
          : 'More navigation'
      }
      expanded={menuOpen}
      onClick={onOpenMenu}
    />
  </nav>
);
