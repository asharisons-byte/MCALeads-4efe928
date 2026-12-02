import React, { useState, useEffect } from 'react';
import {
  Building2,
  Users,
  CreditCard,
  Bell,
  ShieldCheck,
  Plus,
  Trash2,
  Mail,
  Phone,
  Globe,
  MapPin,
  FileText,
  Download,
  CheckCircle,
  X,
  UserCheck,
} from 'lucide-react';
import {
  ClientPortalUser,
  ClientBillingInfo,
  ClientUserRole,
} from '../../types/clientPortal';
import {
  getClientUsers,
  addClientUser,
  removeClientUser,
  createClientInvitation,
  logClientPortalActivity,
  getClientOrganizationDetails,
  updateClientUserPreferences,
} from '../../services/clientPortalService';

interface ClientAccountViewProps {
  currentUser: ClientPortalUser;
  billingInfo: ClientBillingInfo;
  businessName: string;
  onRefresh: () => void;
}

export const ClientAccountView: React.FC<ClientAccountViewProps> = ({
  currentUser,
  billingInfo,
  businessName,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<'profile' | 'team' | 'billing' | 'notifications'>(
    'profile'
  );
  const [usersList, setUsersList] = useState<ClientPortalUser[]>(() =>
    getClientUsers(currentUser.client_id)
  );
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ClientUserRole>('Client Member');
  const [inviteSuccess, setInviteSuccess] = useState<string | null>(null);
  const [invoiceDownloadNotice, setInvoiceDownloadNotice] = useState<string | null>(null);

  const orgDetails = getClientOrganizationDetails(currentUser.client_id);

  // Notification state synced with currentUser
  const [preferences, setPreferences] = useState(currentUser.notification_preferences);
  const [prefSavedNotice, setPrefSavedNotice] = useState(false);

  const isClientOwner = currentUser.role === 'Client Owner';
  const isOwnerOrAdmin =
    currentUser.role === 'Client Owner' || currentUser.role === 'Client Admin';

  useEffect(() => {
    setUsersList(getClientUsers(currentUser.client_id));
    setPreferences(currentUser.notification_preferences);
    if (activeTab === 'billing' && !isClientOwner) {
      setActiveTab('profile');
    } else if (activeTab === 'team' && !isOwnerOrAdmin) {
      setActiveTab('profile');
    }
  }, [currentUser, activeTab, isClientOwner, isOwnerOrAdmin]);

  const handleInviteUser = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || !inviteName.trim()) return;

    addClientUser({
      client_id: currentUser.client_id,
      name: inviteName.trim(),
      email: inviteEmail.trim().toLowerCase(),
      role: inviteRole,
      status: 'Active',
      notification_preferences: {
        email_notifications: true,
        portal_notifications: true,
        report_notifications: true,
        approval_notifications: true,
        service_updates: true,
      },
    });

    createClientInvitation(
      currentUser.client_id,
      businessName,
      inviteName.trim(),
      inviteEmail.trim().toLowerCase(),
      inviteRole
    );

    logClientPortalActivity({
      client_id: currentUser.client_id,
      user_id: currentUser.user_id,
      user_name: currentUser.name,
      activity_type: 'Approval Submitted',
      resource_type: 'auth',
      resource_id: currentUser.user_id,
      details: `Invited team member ${inviteName} as ${inviteRole}`,
    });

    setUsersList(getClientUsers(currentUser.client_id));
    setInviteSuccess(`Successfully invited ${inviteName} (${inviteEmail}) to the portal.`);
    setInviteName('');
    setInviteEmail('');
    setShowInviteModal(false);
    setTimeout(() => setInviteSuccess(null), 4000);
    onRefresh();
  };

  const handleRemoveUser = (targetUserId: string) => {
    if (targetUserId === currentUser.user_id) return;
    removeClientUser(targetUserId);
    setUsersList(getClientUsers(currentUser.client_id));
    onRefresh();
  };

  const handleDownloadInvoice = (invNum: string) => {
    logClientPortalActivity({
      client_id: currentUser.client_id,
      user_id: currentUser.user_id,
      user_name: currentUser.name,
      activity_type: 'File Downloaded',
      resource_type: 'document',
      resource_id: invNum,
      details: `Downloaded Invoice receipt #${invNum}`,
    });

    setInvoiceDownloadNotice(`Invoice receipt #${invNum} downloaded successfully.`);
    setTimeout(() => setInvoiceDownloadNotice(null), 3000);
  };

  const handleTogglePreference = (prefKey: keyof ClientPortalUser['notification_preferences'], checked: boolean) => {
    const updated = { ...preferences, [prefKey]: checked };
    setPreferences(updated);
    updateClientUserPreferences(currentUser.user_id, updated);
    setPrefSavedNotice(true);
    setTimeout(() => setPrefSavedNotice(false), 3000);
  };

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-mca-card dark:bg-slate-900 p-6 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm">
        <div>
          <h2 className="text-xl font-bold text-white">
            {isClientOwner ? 'Account, Team & Billing Settings' : isOwnerOrAdmin ? 'Account & Team Settings' : 'Account Settings'}
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            {isClientOwner
              ? `Manage authorized team access, view billing receipts, and configure notification preferences for ${businessName}.`
              : isOwnerOrAdmin
              ? `Manage authorized team members and configure notification preferences for ${businessName}.`
              : `Review your profile and configure notification preferences for ${businessName}.`}
          </p>
        </div>

        {/* Tab switch buttons */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          {[
            { id: 'profile', label: 'Company Profile', icon: Building2 },
            ...(isOwnerOrAdmin ? [{ id: 'team', label: 'Team Access', icon: Users }] : []),
            ...(isClientOwner ? [{ id: 'billing', label: 'Billing & Retainer', icon: CreditCard }] : []),
            { id: 'notifications', label: 'Notifications', icon: Bell },
          ].map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as any)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors flex items-center gap-1.5 ${
                  activeTab === tab.id
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'bg-mca-hover dark:bg-slate-800 text-slate-400 hover:bg-slate-700'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {inviteSuccess && (
        <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-800/50 text-emerald-300 text-xs flex items-center gap-2 shadow-sm animate-fadeIn">
          <CheckCircle className="w-4 h-4 text-emerald-500" />
          <span>{inviteSuccess}</span>
        </div>
      )}

      {invoiceDownloadNotice && (
        <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-800/50 text-emerald-300 text-xs flex items-center gap-2 shadow-sm animate-fadeIn">
          <CheckCircle className="w-4 h-4 text-emerald-500" />
          <span>{invoiceDownloadNotice}</span>
        </div>
      )}

      {/* TAB 1: COMPANY PROFILE */}
      {activeTab === 'profile' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Building2 className="w-4 h-4 text-indigo-500" />
              Company & Account Details
            </h3>

            <div className="space-y-3 text-xs">
              <div>
                <span className="text-slate-400 block text-[11px]">Business Name</span>
                <span className="font-bold text-white text-sm">
                  {businessName}
                </span>
              </div>

              <div>
                <span className="text-slate-400 block text-[11px]">Signed-In Account</span>
                <span className="font-semibold text-slate-200 flex items-center gap-1.5 mt-0.5">
                  <UserCheck className="w-3.5 h-3.5 text-indigo-400" />
                  {currentUser.name} ({currentUser.role})
                </span>
              </div>

              <div>
                <span className="text-slate-400 block text-[11px]">Email Address</span>
                <span className="font-semibold text-slate-200 flex items-center gap-1.5 mt-0.5">
                  <Mail className="w-3.5 h-3.5 text-slate-400" />
                  {currentUser.email}
                </span>
              </div>

              <div>
                <span className="text-slate-400 block text-[11px]">Primary Phone</span>
                <span className="font-semibold text-slate-200 flex items-center gap-1.5 mt-0.5">
                  <Phone className="w-3.5 h-3.5 text-slate-400" />
                  {currentUser.phone || orgDetails?.phone || 'Not provided'}
                </span>
              </div>

              {orgDetails?.address && (
                <div>
                  <span className="text-slate-400 block text-[11px]">Primary Address</span>
                  <span className="font-semibold text-slate-200 flex items-center gap-1.5 mt-0.5">
                    <MapPin className="w-3.5 h-3.5 text-slate-400" />
                    {orgDetails.address}
                  </span>
                </div>
              )}

              {orgDetails?.website && (
                <div>
                  <span className="text-slate-400 block text-[11px]">Website</span>
                  <span className="font-semibold text-slate-200 flex items-center gap-1.5 mt-0.5">
                    <Globe className="w-3.5 h-3.5 text-slate-400" />
                    {orgDetails.website}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-purple-500" />
              Dedicated Agency Support
            </h3>

            <div className="space-y-3.5 text-xs">
              <div className="p-3.5 rounded-xl bg-mca-void/40 dark:bg-slate-800/50 border border-white/10 space-y-1">
                <span className="text-[10px] font-bold text-indigo-400 uppercase tracking-wider">
                  AI Sales & Client Concierge
                </span>
                <div className="font-bold text-white text-sm">Sophia</div>
                <p className="text-[11px] text-slate-400">
                  Available 24/7 across your portal for report explanations and milestone guidance.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-mca-void/40 dark:bg-slate-800/50 border border-white/10 space-y-1">
                <span className="text-[10px] font-bold text-purple-400 uppercase tracking-wider">
                  Account Management Team
                </span>
                <div className="font-bold text-white">Marketing Charm Agency Operations</div>
                <span className="text-[11px] text-slate-400 flex items-center gap-1">
                  <Mail className="w-3 h-3 text-slate-400" /> support@marketingcharmagency.com
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: TEAM MANAGEMENT (Client Owner & Client Admin only) */}
      {activeTab === 'team' && isOwnerOrAdmin && (
        <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-white">
                Authorized Organization Users
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Manage members of {businessName} authorized to view reports, request services, and submit approvals.
              </p>
            </div>

            {isOwnerOrAdmin && (
              <button
                onClick={() => setShowInviteModal(true)}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors"
              >
                <Plus className="w-4 h-4" />
                <span>Invite Team Member</span>
              </button>
            )}
          </div>

          <div className="divide-y divide-white/5 dark:divide-slate-800 border border-white/10 dark:border-slate-800 rounded-xl overflow-hidden">
            {usersList.map((user) => {
              const isSelf = user.user_id === currentUser.user_id;

              return (
                <div
                  key={user.user_id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-mca-card dark:bg-slate-900"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-mca-hover dark:bg-slate-800 flex items-center justify-center font-bold text-indigo-400 text-xs">
                      {user.name.charAt(0)}
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-white">
                          {user.name}
                        </span>
                        {isSelf && (
                          <span className="text-[10px] bg-indigo-950/50 text-indigo-400 px-1.5 py-0.2 rounded font-bold">
                            You
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 flex items-center gap-2">
                        <span>{user.email}</span>
                        {user.title && <span>• {user.title}</span>}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3">
                    <span
                      className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${
                        user.role === 'Client Owner'
                          ? 'bg-purple-950/50 text-purple-300 border border-purple-800/50'
                          : user.role === 'Client Admin'
                          ? 'bg-indigo-950/50 text-indigo-300 border border-indigo-800/50'
                          : 'bg-mca-hover dark:bg-slate-800 text-slate-200'
                      }`}
                    >
                      {user.role}
                    </span>

                    {isOwnerOrAdmin && !isSelf && user.role !== 'Client Owner' && (
                      <button
                        onClick={() => handleRemoveUser(user.user_id)}
                        className="p-1.5 text-slate-400 hover:text-rose-500 rounded-lg hover:bg-mca-hover dark:hover:bg-slate-800"
                        title="Remove member"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 3: BILLING & RETAINER (Client Owner only) */}
      {activeTab === 'billing' && isClientOwner && (
        <div className="space-y-6">
          <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 p-6 shadow-sm space-y-4">
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-emerald-500" />
              Retainer & Billing Overview
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-mca-void/40 dark:bg-slate-850 border border-white/10 dark:border-slate-800">
                <span className="text-[11px] text-slate-400 block mb-1">Current Plan</span>
                <div className="text-sm font-bold text-white">
                  {billingInfo.current_plan}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-mca-void/40 dark:bg-slate-850 border border-white/10 dark:border-slate-800">
                <span className="text-[11px] text-slate-400 block mb-1">Monthly Retainer</span>
                <div className="text-xl font-black text-white">
                  ${billingInfo.monthly_retainer.toLocaleString()}
                  <span className="text-xs font-normal text-slate-400">/mo</span>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-800/50">
                <span className="text-[11px] text-emerald-300 block mb-1">
                  Account Status
                </span>
                <div className="text-sm font-bold text-emerald-300 flex items-center gap-1.5">
                  <CheckCircle className="w-4 h-4" />
                  {billingInfo.payment_status}
                </div>
              </div>
            </div>
          </div>

          <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm p-6 space-y-4">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <FileText className="w-4 h-4 text-slate-400" />
              Official Invoice Receipts
            </h3>

            {billingInfo.invoices.length > 0 ? (
              <div className="divide-y divide-white/5 dark:divide-slate-800 border border-white/10 dark:border-slate-800 rounded-xl overflow-hidden">
                {billingInfo.invoices.map((inv) => (
                  <div
                    key={inv.invoice_number}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-mca-card dark:bg-slate-900"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-white">
                          {inv.invoice_number}
                        </span>
                        <span className="text-[10px] font-bold bg-emerald-950/50 text-emerald-300 px-2 py-0.5 rounded-full border border-emerald-800/50">
                          {inv.status}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        Period: {inv.service_period} • Issued {inv.date}
                      </div>
                    </div>

                    <div className="flex items-center gap-4">
                      <span className="text-sm font-black text-white">
                        ${inv.amount.toLocaleString()}
                      </span>
                      <button
                        onClick={() => handleDownloadInvoice(inv.invoice_number)}
                        className="px-3 py-1.5 rounded-lg border border-white/10 dark:border-slate-700 hover:bg-mca-void/40 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                      >
                        <Download className="w-3 h-3 text-indigo-500" />
                        <span>Receipt PDF</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-400 border border-white/10 rounded-xl">
                No invoice receipts issued yet.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: NOTIFICATIONS */}
      {activeTab === 'notifications' && (
        <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm p-6 space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-bold text-white">
                Notification Preferences
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Customize how and when you receive milestone and report alerts from Marketing Charm Agency.
              </p>
            </div>

            {prefSavedNotice && (
              <span className="text-xs font-bold text-emerald-400 flex items-center gap-1">
                <CheckCircle className="w-3.5 h-3.5" /> Saved!
              </span>
            )}
          </div>

          <div className="space-y-4 divide-y divide-white/5 dark:divide-slate-800">
            {[
              {
                id: 'report_notifications' as const,
                title: 'Monthly Performance Reports',
                desc: 'Receive alerts when monthly growth and audit digests are published.',
              },
              {
                id: 'approval_notifications' as const,
                title: 'Pending Approvals & Sign-Offs',
                desc: 'Alert when campaign creatives, website changes, or strategy decisions require your review.',
              },
              {
                id: 'service_updates' as const,
                title: 'Active Service Milestone Updates',
                desc: 'Notifications when key technical or local search stages reach completion.',
              },
              {
                id: 'email_notifications' as const,
                title: 'Email Digest Notifications',
                desc: 'Send matching summaries to your verified email address.',
              },
            ].map((pref) => (
              <div key={pref.id} className="pt-4 flex items-center justify-between">
                <div>
                  <h4 className="text-xs font-bold text-white">
                    {pref.title}
                  </h4>
                  <p className="text-[11px] text-slate-400">{pref.desc}</p>
                </div>

                <input
                  type="checkbox"
                  checked={preferences[pref.id]}
                  onChange={(e) => handleTogglePreference(pref.id, e.target.checked)}
                  className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 border-white/15"
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Invite Member Modal */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 dark:border-slate-800 rounded-xl shadow-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-bold text-white">
                  Invite Team Member to Portal
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Grant team members access to {businessName}'s command center.
                </p>
              </div>
              <button
                onClick={() => setShowInviteModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-200"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleInviteUser} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Full Name
                </label>
                <input
                  type="text"
                  required
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="Enter team member's full name"
                  className="w-full bg-mca-void/40 dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs rounded-xl px-3 py-2.5 text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Work Email Address
                </label>
                <input
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="colleague@yourcompany.com"
                  className="w-full bg-mca-void/40 dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs rounded-xl px-3 py-2.5 text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Portal Role
                </label>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as ClientUserRole)}
                  className="w-full bg-mca-void/40 dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs rounded-xl px-3 py-2.5 text-white focus:outline-none"
                >
                  <option value="Client Admin">Client Admin (Can approve items and invite users)</option>
                  <option value="Client Member">Client Member (View reports, submit requests)</option>
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowInviteModal(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-sm"
                >
                  Send Invitation
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
