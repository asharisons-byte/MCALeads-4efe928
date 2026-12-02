import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck,
  ExternalLink,
  Users,
  FolderLock,
  ClipboardList,
  Clock,
  Activity,
  Building2,
  UserPlus,
  Send,
  Plus,
  CheckCircle,
  Lock,
  Unlock,
  Trash2,
  FileText,
  ArrowRight,
  MessageSquare,
  Copy,
  Check,
  Link2,
  Package,
  BarChart3,
} from 'lucide-react';
import {
  ClientPortalUser,
  ClientUserRole,
  SharedDocument,
  ClientRequest,
  ClientApproval,
  ClientPortalActivity,
  ClientPortalAnalytics,
  ClientMessage,
  MessageCategory,
} from '../../types/clientPortal';
import {
  PortalOrganizationRecord,
  StoredPortalUser,
  getPortalOrganizations,
  createPortalClientAccount,
  regenerateClientInviteToken,
  getInviteUrlForToken,
  getClientUsers,
  getAllClientDocumentsForAgency,
  getClientRequests,
  getClientApprovals,
  getClientPortalActivities,
  getClientPortalAnalytics,
  getClientMessages,
  sendAgencyMessage,
  markClientMessagesRead,
  publishClientReport,
  createClientDeliverable,
  updateDocumentSharing,
  addSharedDocument,
  addClientUser,
  removeClientUser,
  createClientInvitation,
  updateClientRequestStatus,
  createAgencyClientApproval,
  toggleClientPortalAccess,
  isClientPortalAccessDisabled,
  getClientOrganizationName,
} from '../../services/clientPortalService';

const AVAILABLE_PORTAL_SERVICES = [
  'Website Development',
  'Website SEO',
  'Technical Optimization',
  'Google Business Profile Optimization',
  'Google Ads Management',
  'Meta Ads Management',
  'Reputation Management',
  'Voice Search Optimization',
  'Lead Generation Systems',
];

interface ClientPortalAgencyHubProps {
  onLaunchPortalAsUser: (user: ClientPortalUser) => void;
  onOpenDirectLogin: () => void;
  onNavigateTab?: (tab: string) => void;
}

export const ClientPortalAgencyHub: React.FC<ClientPortalAgencyHubProps> = ({
  onLaunchPortalAsUser,
  onOpenDirectLogin,
}) => {
  const [organizations, setOrganizations] = useState<PortalOrganizationRecord[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [activeSubTab, setActiveSubTab] = useState<
    'overview' | 'users' | 'messages' | 'documents' | 'requests' | 'approvals' | 'audit_log'
  >('overview');

  // Data states for selected client
  const [users, setUsers] = useState<StoredPortalUser[]>([]);
  const [documents, setDocuments] = useState<SharedDocument[]>([]);
  const [requests, setRequests] = useState<ClientRequest[]>([]);
  const [approvals, setApprovals] = useState<ClientApproval[]>([]);
  const [messages, setMessages] = useState<ClientMessage[]>([]);
  const [activities, setActivities] = useState<ClientPortalActivity[]>([]);
  const [analytics, setAnalytics] = useState<ClientPortalAnalytics | null>(null);
  const [isAccessDisabled, setIsAccessDisabled] = useState(false);

  // Add Client Modal State
  const [showAddClientModal, setShowAddClientModal] = useState(false);
  const [newBizName, setNewBizName] = useState('');
  const [newOwnerName, setNewOwnerName] = useState('');
  const [newOwnerEmail, setNewOwnerEmail] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newRetainer, setNewRetainer] = useState('1500');
  const [newPin, setNewPin] = useState('');
  const [newServices, setNewServices] = useState<string[]>([
    'Website SEO',
    'Google Business Profile Optimization',
  ]);
  const [createdInviteResult, setCreatedInviteResult] = useState<{
    businessName: string;
    ownerEmail: string;
    inviteUrl: string;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Agency Message Reply State
  const [replyCategory, setReplyCategory] = useState<MessageCategory>('General');
  const [replySubject, setReplySubject] = useState('');
  const [replyContent, setReplyContent] = useState('');

  // Quick Report / Deliverable Publish Modals
  const [showReportModal, setShowReportModal] = useState(false);
  const [repTitle, setRepTitle] = useState('');
  const [repPeriod, setRepPeriod] = useState('');
  const [repSummary, setRepSummary] = useState('');
  const [repCalls, setRepCalls] = useState('0');
  const [repInquiries, setRepInquiries] = useState('0');
  const [repTraffic, setRepTraffic] = useState('0');
  const [repImpressions, setRepImpressions] = useState('0');

  const [showDeliverableModal, setShowDeliverableModal] = useState(false);
  const [delTitle, setDelTitle] = useState('');
  const [delService, setDelService] = useState('Website SEO');
  const [delSummary, setDelSummary] = useState('');

  // Invite User Modal State
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ClientUserRole>('Client Admin');
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  // Document Modal State
  const [showAddDocModal, setShowAddDocModal] = useState(false);
  const [newDocTitle, setNewDocTitle] = useState('');
  const [newDocCategory, setNewDocCategory] = useState<SharedDocument['category']>('Deliverables');
  const [newDocVisibility, setNewDocVisibility] = useState<SharedDocument['visibility']>('Share with Client');
  const [newDocUrl, setNewDocUrl] = useState('');

  // Approval Modal State
  const [showNewApprovalModal, setShowNewApprovalModal] = useState(false);
  const [approvalTitle, setApprovalTitle] = useState('');
  const [approvalCategory, setApprovalCategory] = useState<ClientApproval['category']>('Creative Concepts');
  const [approvalDesc, setApprovalDesc] = useState('');
  const [approvalDeadline, setApprovalDeadline] = useState('');

  // Request Reply Modal State
  const [selectedRequestForResponse, setSelectedRequestForResponse] = useState<ClientRequest | null>(null);
  const [agencyResponseText, setAgencyResponseText] = useState('');
  const [agencyResponseStatus, setAgencyResponseStatus] = useState<ClientRequest['status']>('In Progress');

  const loadOrganizations = useCallback(() => {
    const orgs = getPortalOrganizations();
    setOrganizations(orgs);
    setSelectedClientId((prev) => {
      if (prev && orgs.some((o) => o.client_id === prev)) return prev;
      return orgs[0]?.client_id || '';
    });
  }, []);

  useEffect(() => {
    loadOrganizations();
  }, [loadOrganizations]);

  const refreshClientData = useCallback(() => {
    if (!selectedClientId) {
      setUsers([]);
      setDocuments([]);
      setRequests([]);
      setApprovals([]);
      setMessages([]);
      setActivities([]);
      setAnalytics(null);
      setIsAccessDisabled(false);
      return;
    }
    setUsers(getClientUsers(selectedClientId));
    setDocuments(getAllClientDocumentsForAgency(selectedClientId));
    setRequests(getClientRequests(selectedClientId));
    setApprovals(getClientApprovals(selectedClientId));
    setMessages(getClientMessages(selectedClientId));
    setActivities(getClientPortalActivities(selectedClientId));
    setAnalytics(getClientPortalAnalytics(selectedClientId));
    setIsAccessDisabled(isClientPortalAccessDisabled(selectedClientId));
  }, [selectedClientId]);

  useEffect(() => {
    refreshClientData();
  }, [refreshClientData]);

  useEffect(() => {
    if (activeSubTab === 'messages' && selectedClientId) {
      markClientMessagesRead(selectedClientId, 'agency');
      setMessages(getClientMessages(selectedClientId));
    }
  }, [activeSubTab, selectedClientId]);

  const currentOrg = organizations.find((o) => o.client_id === selectedClientId) || null;
  const currentBusinessName = currentOrg?.business_name || (selectedClientId ? getClientOrganizationName(selectedClientId) : 'No Client Selected');

  const handleCopyText = async (text: string, idKey: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback ignored in restricted clipboard contexts
    }
    setCopiedId(idKey);
    setTimeout(() => setCopiedId(null), 2500);
  };

  const handleToggleServiceOption = (srv: string) => {
    setNewServices((prev) =>
      prev.includes(srv) ? prev.filter((s) => s !== srv) : [...prev, srv]
    );
  };

  const handleCreateClient = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBizName.trim() || !newOwnerName.trim() || !newOwnerEmail.trim()) return;

    const created = createPortalClientAccount({
      business_name: newBizName.trim(),
      owner_name: newOwnerName.trim(),
      owner_email: newOwnerEmail.trim().toLowerCase(),
      phone: newPhone.trim(),
      services: newServices,
      monthly_retainer: Number(newRetainer) || 0,
      pin: newPin.trim() || undefined,
    });

    loadOrganizations();
    setSelectedClientId(created.client.client_id);
    setCreatedInviteResult({
      businessName: created.client.business_name,
      ownerEmail: created.user.email,
      inviteUrl: created.invite_url,
    });

    setNewBizName('');
    setNewOwnerName('');
    setNewOwnerEmail('');
    setNewPhone('');
    setNewRetainer('1500');
    setNewPin('');
    setShowAddClientModal(false);
    refreshClientData();
  };

  const handleToggleAccess = () => {
    if (!selectedClientId) return;
    const nextState = !isAccessDisabled;
    toggleClientPortalAccess(selectedClientId, nextState);
    setIsAccessDisabled(nextState);
  };

  const handleSendInvite = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !inviteName.trim() || !inviteEmail.trim()) return;

    const inv = createClientInvitation(
      selectedClientId,
      currentBusinessName,
      inviteName.trim(),
      inviteEmail.trim().toLowerCase(),
      inviteRole
    );

    addClientUser({
      client_id: selectedClientId,
      name: inviteName.trim(),
      email: inviteEmail.trim().toLowerCase(),
      role: inviteRole,
      status: 'Active',
      invite_token: inv.token,
      notification_preferences: {
        email_notifications: true,
        portal_notifications: true,
        report_notifications: true,
        approval_notifications: true,
        service_updates: true,
      },
    });

    const inviteUrl = getInviteUrlForToken(inv.token) || '';
    setInviteNotice(`Invitation created for ${inviteEmail}. Invite link: ${inviteUrl}`);
    setInviteName('');
    setInviteEmail('');
    refreshClientData();
  };

  const handleAddDocument = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !newDocTitle.trim()) return;

    addSharedDocument({
      client_id: selectedClientId,
      title: newDocTitle.trim(),
      category: newDocCategory,
      visibility: newDocVisibility,
      file_type: 'pdf',
      file_size: '2.4 MB',
      file_url: newDocUrl.trim() || undefined,
      shared_by: 'Agency Operations Lead',
    });

    setNewDocTitle('');
    setNewDocUrl('');
    setShowAddDocModal(false);
    refreshClientData();
  };

  const handleDocVisibilityChange = (docId: string, newVisibility: SharedDocument['visibility']) => {
    updateDocumentSharing(docId, newVisibility);
    refreshClientData();
  };

  const handleCreateApproval = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !approvalTitle.trim()) return;

    createAgencyClientApproval(selectedClientId, {
      title: approvalTitle.trim(),
      category: approvalCategory,
      description: approvalDesc.trim() || 'Client sign-off requested for scheduled deployment.',
      deadline: approvalDeadline || new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10),
    });

    setApprovalTitle('');
    setApprovalDesc('');
    setShowNewApprovalModal(false);
    refreshClientData();
  };

  const handleUpdateReqStatus = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRequestForResponse) return;

    updateClientRequestStatus(
      selectedRequestForResponse.request_id,
      agencyResponseStatus,
      agencyResponseText.trim() || undefined,
      `task_ops_${Date.now().toString().slice(-4)}`
    );

    setSelectedRequestForResponse(null);
    setAgencyResponseText('');
    refreshClientData();
  };

  const handleSendAgencyReply = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !replyContent.trim()) return;

    sendAgencyMessage(selectedClientId, {
      category: replyCategory,
      subject: replySubject.trim() || 'Account Manager Update',
      content: replyContent.trim(),
    });

    setReplySubject('');
    setReplyContent('');
    refreshClientData();
  };

  const handlePublishReport = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !repTitle.trim() || !repPeriod.trim()) return;

    publishClientReport(selectedClientId, {
      title: repTitle.trim(),
      period: repPeriod.trim(),
      executive_summary: repSummary.trim() || `${repPeriod} performance summary for ${currentBusinessName}.`,
      calls_generated: Number(repCalls) || 0,
      qualified_inquiries: Number(repInquiries) || 0,
      website_traffic: Number(repTraffic) || 0,
      impressions: Number(repImpressions) || 0,
    });

    setRepTitle('');
    setRepPeriod('');
    setRepSummary('');
    setShowReportModal(false);
    refreshClientData();
  };

  const handleCreateDeliverable = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !delTitle.trim()) return;

    createClientDeliverable(selectedClientId, {
      title: delTitle.trim(),
      service_name: delService,
      summary: delSummary.trim() || 'Completed agency deliverable ready for client review.',
    });

    setDelTitle('');
    setDelSummary('');
    setShowDeliverableModal(false);
    refreshClientData();
  };

  const handleLaunchPortal = (specificRole?: ClientUserRole) => {
    if (!selectedClientId || !currentOrg) return;

    const targetRole: ClientUserRole = specificRole || 'Client Owner';
    const exactMatch = users.find((u) => u.role === targetRole);

    if (exactMatch) {
      onLaunchPortalAsUser(exactMatch);
      return;
    }

    // Construct an isolated role-preview user with the exact requested role so
    // Client Owner, Client Admin, and Client Member permission boundaries can always be tested.
    const baseName = currentOrg.owner_name || 'Client Contact';
    const previewUser: ClientPortalUser = {
      user_id: `usr_preview_${selectedClientId}_${targetRole.toLowerCase().replace(/\s+/g, '_')}`,
      client_id: selectedClientId,
      name: targetRole === 'Client Owner' ? baseName : `${baseName} (${targetRole} Preview)`,
      email: currentOrg.owner_email || '',
      role: targetRole,
      title:
        targetRole === 'Client Owner'
          ? 'Owner / Primary Contact'
          : targetRole === 'Client Admin'
          ? 'Operations Admin (Preview)'
          : 'Team Member (Preview)',
      status: 'Active',
      created_at: new Date().toISOString(),
      notification_preferences: {
        email_notifications: true,
        portal_notifications: true,
        report_notifications: true,
        approval_notifications: true,
        service_updates: true,
      },
    };
    onLaunchPortalAsUser(previewUser);
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Top Hero Banner: Agency Control Center */}
      <div className="bg-gradient-to-r from-slate-900 via-purple-950 to-indigo-950 rounded-xl p-6 sm:p-8 text-white border border-purple-900/50 shadow-2xl relative overflow-hidden">
        <div className="absolute right-0 top-0 w-96 h-96 bg-purple-500/10 rounded-full blur-3xl pointer-events-none -mr-20 -mt-20"></div>

        <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-purple-500/20 text-purple-300 border border-purple-500/40 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5" />
                Client Portal Management
              </span>
              <span className="text-xs text-slate-300 font-medium">
                Multi-Tenant Client Access & Content Controls
              </span>
              {selectedClientId && isAccessDisabled && (
                <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/30 text-rose-300 border border-rose-500/40 flex items-center gap-1">
                  <Lock className="w-3 h-3" />
                  Portal Access Suspended
                </span>
              )}
            </div>

            <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
              Client Portal & Experience Platform
            </h1>
            <p className="text-xs sm:text-sm text-slate-300 max-w-3xl leading-relaxed">
              Onboard client accounts, generate secure portal invite links, publish reports and deliverables, review client sign-offs, and reply to client messages.
            </p>
          </div>

          {/* Quick Launchpad Buttons */}
          <div className="shrink-0 flex flex-wrap items-center gap-3">
            <button
              onClick={() => setShowAddClientModal(true)}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg shadow-emerald-600/20 flex items-center gap-2 transition-all"
            >
              <Plus className="w-4 h-4" />
              <span>Add Client to Portal</span>
            </button>

            {selectedClientId && (
              <button
                onClick={() => handleLaunchPortal('Client Owner')}
                className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-purple-500 to-indigo-600 hover:from-purple-600 hover:to-indigo-700 text-white text-xs font-bold shadow-lg shadow-purple-500/25 flex items-center gap-2 transition-all"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Preview Client Portal</span>
              </button>
            )}

            <button
              onClick={onOpenDirectLogin}
              className="px-4 py-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-700 text-slate-200 hover:text-white text-xs font-semibold border border-slate-700/80 flex items-center gap-2 transition-colors"
            >
              <Users className="w-4 h-4 text-slate-400" />
              <span>Open Client Sign-In Page</span>
            </button>
          </div>
        </div>

        {/* Client Organization Selector Bar */}
        <div className="mt-6 pt-5 border-t border-purple-900/40 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3 flex-wrap">
            <Building2 className="w-4 h-4 text-purple-400 shrink-0" />
            <span className="text-xs font-bold text-slate-300">Active Client Account:</span>
            {organizations.length > 0 ? (
              <select
                value={selectedClientId}
                onChange={(e) => setSelectedClientId(e.target.value)}
                className="bg-slate-800/90 border border-purple-800/60 rounded-xl px-3 py-1.5 text-xs font-bold text-white focus:outline-none focus:ring-2 focus:ring-purple-500"
              >
                {organizations.map((org) => (
                  <option key={org.client_id} value={org.client_id}>
                    {org.business_name} (${org.monthly_retainer.toLocaleString()}/mo • {org.status})
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs text-slate-400 italic">
                No portal clients yet — click "Add Client to Portal" to create one.
              </span>
            )}
          </div>

          {selectedClientId && (
            <div className="flex items-center flex-wrap gap-2 text-xs">
              <button
                onClick={handleToggleAccess}
                className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 transition-colors ${
                  isAccessDisabled
                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40 hover:bg-rose-500/30'
                    : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30'
                }`}
              >
                {isAccessDisabled ? (
                  <>
                    <Lock className="w-3.5 h-3.5" />
                    <span>Portal Access Disabled (Enable)</span>
                  </>
                ) : (
                  <>
                    <Unlock className="w-3.5 h-3.5" />
                    <span>Portal Access Active (Disable)</span>
                  </>
                )}
              </button>

              <button
                onClick={() => {
                  setInviteNotice(null);
                  setShowInviteModal(true);
                }}
                className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold flex items-center gap-1.5 transition-colors"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Invite Client User</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Created Client Invite Link Confirmation Banner */}
      {createdInviteResult && (
        <div className="bg-emerald-950/50 border border-emerald-700/60 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-bold text-emerald-300">
              <CheckCircle className="w-4 h-4" />
              <span>Portal Account Created for {createdInviteResult.businessName}</span>
            </div>
            <p className="text-xs text-slate-300">
              Share this unique sign-in invite link with <strong>{createdInviteResult.ownerEmail}</strong>:
            </p>
            <code className="block text-[11px] bg-slate-950/80 border border-emerald-800/50 rounded-lg px-3 py-2 text-emerald-200 break-all">
              {createdInviteResult.inviteUrl}
            </code>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => handleCopyText(createdInviteResult.inviteUrl, 'banner_invite')}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5"
            >
              {copiedId === 'banner_invite' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedId === 'banner_invite' ? 'Copied!' : 'Copy Invite Link'}</span>
            </button>
            <button
              onClick={() => setCreatedInviteResult(null)}
              className="px-3 py-2 rounded-xl bg-slate-800 text-slate-300 text-xs font-semibold hover:bg-slate-700"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Existing Portal Clients Directory */}
      <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 overflow-hidden shadow-sm">
        <div className="p-4 border-b border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Users className="w-4 h-4 text-purple-400" />
              <span>Portal Client Accounts ({organizations.length})</span>
            </h2>
            <p className="text-[11px] text-slate-400">
              All client organizations provisioned for the client portal, their active status, last login timestamp, and direct invite links.
            </p>
          </div>
          <button
            onClick={() => setShowAddClientModal(true)}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 self-start sm:self-auto"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Client</span>
          </button>
        </div>

        {organizations.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <Building2 className="w-10 h-10 text-slate-600 mx-auto" />
            <div className="text-sm font-semibold text-white">No Client Accounts Created Yet</div>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              Add your first client to generate an isolated client portal workspace and shareable login link.
            </p>
            <button
              onClick={() => setShowAddClientModal(true)}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Client to Portal</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-mca-void/40 text-slate-400 font-semibold border-b border-white/10">
                <tr>
                  <th className="p-3.5">Business Name</th>
                  <th className="p-3.5">Owner & Email</th>
                  <th className="p-3.5">Retainer</th>
                  <th className="p-3.5">Status</th>
                  <th className="p-3.5">Last Login</th>
                  <th className="p-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-slate-200">
                {organizations.map((org) => {
                  const orgUsers = getClientUsers(org.client_id);
                  const ownerUser = orgUsers.find((u) => u.role === 'Client Owner') || orgUsers[0];
                  const disabled = isClientPortalAccessDisabled(org.client_id);
                  const lastLogin = ownerUser?.last_login
                    ? new Date(ownerUser.last_login).toLocaleString()
                    : 'Never logged in';
                  const tokenUrl = getInviteUrlForToken(ownerUser?.invite_token);

                  return (
                    <tr
                      key={org.client_id}
                      onClick={() => setSelectedClientId(org.client_id)}
                      className={`cursor-pointer transition-colors ${
                        selectedClientId === org.client_id
                          ? 'bg-purple-950/30'
                          : 'hover:bg-mca-void/40'
                      }`}
                    >
                      <td className="p-3.5 font-bold text-white">
                        {org.business_name}
                        <div className="text-[10px] font-normal text-slate-400 mt-0.5">
                          {org.services.length} service{org.services.length === 1 ? '' : 's'}
                        </div>
                      </td>
                      <td className="p-3.5">
                        <div className="font-semibold text-slate-200">{org.owner_name}</div>
                        <div className="text-[11px] text-slate-400 font-mono">{org.owner_email}</div>
                      </td>
                      <td className="p-3.5 font-mono font-bold text-emerald-400">
                        ${org.monthly_retainer.toLocaleString()}/mo
                      </td>
                      <td className="p-3.5">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            disabled
                              ? 'bg-rose-950/60 text-rose-300 border border-rose-800/60'
                              : 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/60'
                          }`}
                        >
                          {disabled ? 'Suspended' : org.status}
                        </span>
                      </td>
                      <td className="p-3.5 text-[11px] text-slate-400 font-mono">{lastLogin}</td>
                      <td className="p-3.5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            onClick={() => {
                              if (tokenUrl) {
                                handleCopyText(tokenUrl, `row_${org.client_id}`);
                              } else if (ownerUser) {
                                const newTok = regenerateClientInviteToken(ownerUser.user_id);
                                const freshUrl = getInviteUrlForToken(newTok);
                                if (freshUrl) handleCopyText(freshUrl, `row_${org.client_id}`);
                                refreshClientData();
                              }
                            }}
                            className="px-2.5 py-1 rounded-lg bg-mca-hover hover:bg-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1"
                          >
                            {copiedId === `row_${org.client_id}` ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-300">Copied Link</span>
                              </>
                            ) : (
                              <>
                                <Link2 className="w-3 h-3 text-indigo-400" />
                                <span>Copy Invite Link</span>
                              </>
                            )}
                          </button>

                          {ownerUser && (
                            <button
                              onClick={() => onLaunchPortalAsUser(ownerUser)}
                              className="px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-[11px] font-semibold flex items-center gap-1"
                            >
                              <ExternalLink className="w-3 h-3" />
                              <span>Open</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Selected Organization Workspace Controls */}
      {selectedClientId && currentOrg && (
        <>
          {/* Navigation Sub-Tabs */}
          <div className="flex items-center gap-2 border-b border-white/10 pb-2 overflow-x-auto">
            {[
              { id: 'overview', label: 'Organization Overview', icon: Building2 },
              { id: 'users', label: `Client Users (${users.length})`, icon: Users },
              {
                id: 'messages',
                label: `Messages (${messages.length})`,
                icon: MessageSquare,
                badge: messages.filter((m) => m.sender_type === 'client' && !m.read_by_agency).length,
              },
              { id: 'documents', label: `Shared Documents (${documents.length})`, icon: FolderLock },
              {
                id: 'requests',
                label: `Client Requests (${requests.length})`,
                icon: ClipboardList,
                badge: requests.filter((r) => r.status === 'Submitted').length,
              },
              {
                id: 'approvals',
                label: `Sign-Offs & Approvals (${approvals.length})`,
                icon: Clock,
                badge: approvals.filter((a) => a.status === 'Pending').length,
              },
              { id: 'audit_log', label: 'Audit Trail & Analytics', icon: Activity },
            ].map((tab) => {
              const Icon = tab.icon;
              const isActive = activeSubTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveSubTab(tab.id as any)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 shrink-0 ${
                    isActive
                      ? 'bg-purple-600 text-white shadow-md shadow-purple-600/20'
                      : 'bg-mca-card dark:bg-slate-900 text-slate-300 border border-white/10 hover:bg-mca-void/40'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{tab.label}</span>
                  {tab.badge ? (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] font-extrabold bg-amber-500 text-white">
                      {tab.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* SUB-TAB 1: ORGANIZATION OVERVIEW */}
          {activeSubTab === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Retainer MRR
                  </span>
                  <span className="text-xl font-black text-white">
                    ${currentOrg.monthly_retainer.toLocaleString()}
                  </span>
                  <span className="text-[10px] text-emerald-400 font-bold block">
                    {currentOrg.status}
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Portal Users
                  </span>
                  <span className="text-xl font-black text-purple-400">
                    {users.length}
                  </span>
                  <span className="text-[10px] text-slate-400 block">
                    {users.filter((u) => u.status === 'Active').length} Active
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Pending Approvals
                  </span>
                  <span className="text-xl font-black text-amber-400">
                    {approvals.filter((a) => a.status === 'Pending').length}
                  </span>
                  <span className="text-[10px] text-amber-300 font-semibold block">
                    Awaiting Sign-off
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Open Requests
                  </span>
                  <span className="text-xl font-black text-indigo-400">
                    {requests.filter((r) => r.status !== 'Completed' && r.status !== 'Closed').length}
                  </span>
                  <span className="text-[10px] text-indigo-300 font-semibold block">
                    In Ops Queue
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Total Logins
                  </span>
                  <span className="text-xl font-black text-emerald-400">
                    {analytics?.total_logins ?? 0}
                  </span>
                  <span className="text-[10px] text-slate-400 font-semibold block">
                    {analytics?.engagement_level || 'Low'} Engagement
                  </span>
                </div>

                <div className="p-4 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-1">
                  <span className="text-[11px] text-slate-400 font-semibold block">
                    Reports Viewed
                  </span>
                  <span className="text-xl font-black text-blue-400">
                    {analytics?.reports_viewed_count ?? 0}
                  </span>
                  <span className="text-[10px] text-slate-400 font-semibold block">
                    Portal Activity
                  </span>
                </div>
              </div>

              {/* Agency Content Publishing Actions */}
              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 p-6 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-sm font-bold text-white">
                    Publish Reports & Deliverables for {currentBusinessName}
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Deliverables and monthly performance reports published here appear immediately in the client's portal.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => setShowReportModal(true)}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-1.5"
                  >
                    <BarChart3 className="w-3.5 h-3.5" />
                    <span>Publish Performance Report</span>
                  </button>
                  <button
                    onClick={() => setShowDeliverableModal(true)}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5"
                  >
                    <Package className="w-3.5 h-3.5" />
                    <span>Upload Deliverable</span>
                  </button>
                </div>
              </div>

              {/* Quick Preview Grid */}
              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 p-6 shadow-sm space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-white/5">
                  <div>
                    <h3 className="text-base font-bold text-white">
                      Role Preview & Permission Testing
                    </h3>
                    <p className="text-xs text-slate-400">
                      Preview the live client-facing portal boundaries for {currentBusinessName}.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  {[
                    {
                      role: 'Client Owner' as const,
                      title: 'Owner Portal View',
                      desc: 'Full visibility, approvals, team management, billing invoices & contracts.',
                      color: 'border-purple-700/60 bg-purple-950/40 text-purple-200',
                      btnColor: 'bg-purple-600 hover:bg-purple-700 text-white',
                    },
                    {
                      role: 'Client Admin' as const,
                      title: 'Admin Portal View',
                      desc: 'Review deliverables, approve ad creatives, submit requests, and invite peers.',
                      color: 'border-indigo-700/60 bg-indigo-950/40 text-indigo-200',
                      btnColor: 'bg-blue-600 hover:bg-blue-500 text-white',
                    },
                    {
                      role: 'Client Member' as const,
                      title: 'Team Member View',
                      desc: 'View reports, inspect live milestone progress, and submit work requests.',
                      color: 'border-white/15 bg-mca-void/50 text-slate-200',
                      btnColor: 'bg-slate-800 hover:bg-slate-700 text-white',
                    },
                  ].map((item, idx) => (
                    <div
                      key={idx}
                      className={`p-5 rounded-xl border ${item.color} flex flex-col justify-between space-y-4`}
                    >
                      <div className="space-y-1.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-mca-card border border-white/10">
                          {item.role}
                        </span>
                        <h4 className="text-sm font-bold">{item.title}</h4>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          {item.desc}
                        </p>
                      </div>

                      <button
                        onClick={() => handleLaunchPortal(item.role)}
                        className={`w-full py-2.5 px-4 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${item.btnColor}`}
                      >
                        <span>Launch as {item.role}</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 2: CLIENT USERS MANAGEMENT */}
          {activeSubTab === 'users' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Authorized Client Users for {currentBusinessName}
                  </h3>
                  <p className="text-xs text-slate-400">
                    Manage roles, inspect last login activity, and copy direct invite links.
                  </p>
                </div>

                <button
                  onClick={() => {
                    setInviteNotice(null);
                    setShowInviteModal(true);
                  }}
                  className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>Invite New User</span>
                </button>
              </div>

              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 overflow-hidden shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-mca-void/40 text-slate-400 font-semibold border-b border-white/10">
                      <tr>
                        <th className="p-4">User Name</th>
                        <th className="p-4">Email Address</th>
                        <th className="p-4">Assigned Role</th>
                        <th className="p-4">Status</th>
                        <th className="p-4">Last Login</th>
                        <th className="p-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 text-slate-200">
                      {users.map((user) => {
                        const inviteLink = getInviteUrlForToken(user.invite_token);
                        return (
                          <tr key={user.user_id} className="hover:bg-mca-void/40 transition-colors">
                            <td className="p-4 font-bold text-white">{user.name}</td>
                            <td className="p-4 font-mono text-slate-400">{user.email}</td>
                            <td className="p-4">
                              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-950 text-indigo-300 border border-indigo-800/50">
                                {user.role}
                              </span>
                            </td>
                            <td className="p-4">
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950 text-emerald-300">
                                {user.status}
                              </span>
                            </td>
                            <td className="p-4 text-slate-400 font-mono text-[11px]">
                              {user.last_login ? new Date(user.last_login).toLocaleString() : 'Never'}
                            </td>
                            <td className="p-4 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <button
                                  onClick={() => {
                                    if (inviteLink) {
                                      handleCopyText(inviteLink, `usr_${user.user_id}`);
                                    } else {
                                      const tok = regenerateClientInviteToken(user.user_id);
                                      const url = getInviteUrlForToken(tok);
                                      if (url) handleCopyText(url, `usr_${user.user_id}`);
                                      refreshClientData();
                                    }
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-mca-hover hover:bg-slate-700 text-slate-200 font-semibold flex items-center gap-1 text-[11px]"
                                >
                                  <Copy className="w-3 h-3" />
                                  <span>{copiedId === `usr_${user.user_id}` ? 'Copied!' : 'Copy Invite Link'}</span>
                                </button>
                                <button
                                  onClick={() => onLaunchPortalAsUser(user)}
                                  className="px-2.5 py-1 rounded-lg bg-mca-hover hover:bg-purple-950 text-slate-200 hover:text-purple-300 font-semibold flex items-center gap-1 text-[11px]"
                                >
                                  <ExternalLink className="w-3 h-3" />
                                  <span>Preview</span>
                                </button>
                                {user.role !== 'Client Owner' && (
                                  <button
                                    onClick={() => {
                                      removeClientUser(user.user_id);
                                      refreshClientData();
                                    }}
                                    className="p-1 rounded-lg text-slate-400 hover:text-rose-500 transition-colors"
                                    title="Revoke User Access"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {users.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-8 text-center text-slate-400">
                            No portal users added for this organization yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 3: CLIENT MESSAGES */}
          {activeSubTab === 'messages' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-bold text-white">
                  Direct Messages with {currentBusinessName}
                </h3>
                <p className="text-xs text-slate-400">
                  Read client portal messages and send direct account manager replies.
                </p>
              </div>

              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 p-5 space-y-4">
                <div className="max-h-80 overflow-y-auto space-y-3 pr-1">
                  {messages.map((m) => (
                    <div
                      key={m.message_id}
                      className={`p-3.5 rounded-xl text-xs border ${
                        m.sender_type === 'agency'
                          ? 'bg-indigo-950/40 border-indigo-800/60 ml-8'
                          : 'bg-mca-void/50 border-white/10 mr-8'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="font-bold text-white">
                          {m.sender_name} ({m.sender_role})
                        </span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          {m.category} • {new Date(m.created_at).toLocaleString()}
                        </span>
                      </div>
                      {m.subject && (
                        <div className="text-[11px] font-semibold text-indigo-300 mb-1">
                          Subject: {m.subject}
                        </div>
                      )}
                      <p className="text-slate-200 whitespace-pre-wrap">{m.content}</p>
                    </div>
                  ))}
                  {messages.length === 0 && (
                    <div className="py-8 text-center text-xs text-slate-400">
                      No messages exchanged with {currentBusinessName} yet.
                    </div>
                  )}
                </div>

                <form onSubmit={handleSendAgencyReply} className="pt-3 border-t border-white/10 space-y-3 text-xs">
                  <div className="flex flex-wrap gap-2">
                    <select
                      value={replyCategory}
                      onChange={(e) => setReplyCategory(e.target.value as MessageCategory)}
                      className="bg-mca-void/40 border border-white/10 rounded-lg px-3 py-1.5 text-white"
                    >
                      {['General', 'Service Question', 'Support', 'Strategy', 'Billing', 'Urgent'].map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={replySubject}
                      onChange={(e) => setReplySubject(e.target.value)}
                      placeholder="Reply subject (optional)..."
                      className="flex-1 bg-mca-void/40 border border-white/10 rounded-lg px-3 py-1.5 text-white"
                    />
                  </div>
                  <div className="flex gap-2">
                    <textarea
                      rows={2}
                      value={replyContent}
                      onChange={(e) => setReplyContent(e.target.value)}
                      placeholder={`Write an agency reply to ${currentBusinessName}...`}
                      className="flex-1 bg-mca-void/40 border border-white/10 rounded-xl p-2.5 text-white"
                    />
                    <button
                      type="submit"
                      disabled={!replyContent.trim()}
                      className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-bold flex items-center gap-1.5"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Reply</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* SUB-TAB 4: SHARED DOCUMENTS GOVERNANCE */}
          {activeSubTab === 'documents' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Content Sharing Governance for {currentBusinessName}
                  </h3>
                  <p className="text-xs text-slate-400">
                    Control document visibility. Documents set to "Internal Only" remain locked to agency personnel.
                  </p>
                </div>

                <button
                  onClick={() => setShowAddDocModal(true)}
                  className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Share New Document</span>
                </button>
              </div>

              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 overflow-hidden shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-mca-void/40 text-slate-400 font-semibold border-b border-white/10">
                      <tr>
                        <th className="p-4">Document Title</th>
                        <th className="p-4">Category</th>
                        <th className="p-4">Format</th>
                        <th className="p-4">Uploaded By</th>
                        <th className="p-4">Visibility Setting</th>
                        <th className="p-4 text-right">Downloads</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 text-slate-200">
                      {documents.map((doc) => (
                        <tr key={doc.document_id} className="hover:bg-mca-void/40 transition-colors">
                          <td className="p-4">
                            <div className="flex items-center gap-2.5">
                              <FileText className="w-4 h-4 text-slate-400" />
                              <span className="font-bold text-white">{doc.title}</span>
                            </div>
                          </td>
                          <td className="p-4">
                            <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-mca-hover text-slate-300">
                              {doc.category}
                            </span>
                          </td>
                          <td className="p-4 font-mono font-bold text-slate-400 uppercase">
                            {doc.file_type} ({doc.file_size})
                          </td>
                          <td className="p-4 text-slate-400">{doc.shared_by}</td>
                          <td className="p-4">
                            <select
                              value={doc.visibility}
                              onChange={(e) =>
                                handleDocVisibilityChange(doc.document_id, e.target.value as any)
                              }
                              className={`text-xs font-bold px-2.5 py-1 rounded-lg border focus:outline-none ${
                                doc.visibility === 'Share with Client'
                                  ? 'bg-emerald-950/50 text-emerald-300 border-emerald-700/60'
                                  : doc.visibility === 'Shared with Specific Client User'
                                  ? 'bg-indigo-950/50 text-indigo-300 border-indigo-700/60'
                                  : 'bg-rose-950/50 text-rose-300 border-rose-700/60'
                              }`}
                            >
                              <option value="Share with Client">Share with Client (Portal)</option>
                              <option value="Shared with Specific Client User">Specific Client User Only</option>
                              <option value="Internal Only">Internal Only (Locked)</option>
                            </select>
                          </td>
                          <td className="p-4 text-right font-mono font-bold text-slate-400">
                            {doc.download_count}
                          </td>
                        </tr>
                      ))}
                      {documents.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-8 text-center text-slate-400">
                            No shared documents uploaded yet for this organization.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 5: CLIENT REQUESTS QUEUE */}
          {activeSubTab === 'requests' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-bold text-white">
                  Client Service & Modification Requests
                </h3>
                <p className="text-xs text-slate-400">
                  Inquiries and change orders submitted through the client portal.
                </p>
              </div>

              <div className="space-y-3">
                {requests.map((req) => (
                  <div
                    key={req.request_id}
                    className="p-5 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-mca-hover text-slate-200">
                          {req.priority} Priority
                        </span>
                        <span className="text-xs font-bold px-2 py-0.5 rounded bg-purple-950/50 text-purple-300 border border-purple-800/50">
                          {req.category}
                        </span>
                        <h4 className="text-sm font-bold text-white">{req.subject}</h4>
                      </div>

                      <span className="px-3 py-1 rounded-full text-xs font-bold shrink-0 bg-amber-950 text-amber-300">
                        Status: {req.status}
                      </span>
                    </div>

                    <p className="text-xs text-slate-300 bg-mca-void/40 p-3 rounded-xl">
                      {req.description}
                    </p>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-400 pt-2 border-t border-white/5">
                      <span>
                        Submitted by <strong>{req.submitted_by.name}</strong> ({req.submitted_by.role}) on{' '}
                        {new Date(req.created_at).toLocaleDateString()}
                      </span>

                      <button
                        onClick={() => {
                          setSelectedRequestForResponse(req);
                          setAgencyResponseStatus(req.status);
                          setAgencyResponseText(req.agency_response || '');
                        }}
                        className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold transition-colors"
                      >
                        Manage & Reply to Request
                      </button>
                    </div>
                  </div>
                ))}
                {requests.length === 0 && (
                  <div className="p-8 rounded-xl bg-mca-card border border-white/10 text-center text-xs text-slate-400">
                    No client requests submitted yet.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 6: CLIENT APPROVALS TRACKER */}
          {activeSubTab === 'approvals' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Client Sign-Off & Approval Workflow
                  </h3>
                  <p className="text-xs text-slate-400">
                    Track client decisions on ad creatives, budget adjustments, and website updates.
                  </p>
                </div>

                <button
                  onClick={() => setShowNewApprovalModal(true)}
                  className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create Approval Request</span>
                </button>
              </div>

              <div className="space-y-3">
                {approvals.map((appr) => (
                  <div
                    key={appr.approval_id}
                    className="p-5 rounded-xl bg-mca-card dark:bg-slate-900 border border-white/10 shadow-sm space-y-3"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-mca-hover text-slate-200">
                          {appr.category}
                        </span>
                        <h4 className="text-sm font-bold text-white">{appr.title}</h4>
                      </div>

                      <span className="px-3 py-1 rounded-full text-xs font-bold bg-amber-950 text-amber-300">
                        {appr.status}
                      </span>
                    </div>

                    <p className="text-xs text-slate-300 leading-relaxed">
                      {appr.description}
                    </p>

                    {appr.client_feedback && (
                      <div className="p-3 rounded-xl bg-amber-950/50 border border-amber-800/50 text-xs">
                        <strong className="text-amber-300 font-bold block mb-0.5">
                          Client Feedback Notes:
                        </strong>
                        <span className="text-amber-200/90">"{appr.client_feedback}"</span>
                      </div>
                    )}

                    <div className="flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-white/5">
                      <span>Requested: {new Date(appr.requested_at).toLocaleDateString()}</span>
                      {appr.responded_by && (
                        <span>
                          Decided by {appr.responded_by.name} on{' '}
                          {appr.responded_at ? new Date(appr.responded_at).toLocaleDateString() : 'N/A'}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
                {approvals.length === 0 && (
                  <div className="p-8 rounded-xl bg-mca-card border border-white/10 text-center text-xs text-slate-400">
                    No approval requests created yet.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 7: AUDIT LOG & PORTAL ENGAGEMENT */}
          {activeSubTab === 'audit_log' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-bold text-white">
                  Client Portal Audit Log & Security Trail
                </h3>
                <p className="text-xs text-slate-400">
                  Chronological audit history for {currentBusinessName}.
                </p>
              </div>

              <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 overflow-hidden shadow-sm">
                <div className="p-4 bg-mca-void/40 border-b border-white/10 flex items-center justify-between text-xs font-semibold text-slate-400">
                  <span>Timestamp & User</span>
                  <span>Activity Type</span>
                  <span>Details</span>
                </div>
                <div className="divide-y divide-white/5 max-h-96 overflow-y-auto">
                  {activities.map((act) => (
                    <div
                      key={act.activity_id}
                      className="p-4 flex items-center justify-between text-xs hover:bg-mca-void/40 transition-colors"
                    >
                      <div className="space-y-0.5">
                        <span className="font-bold text-white block">{act.user_name}</span>
                        <span className="text-[11px] text-slate-400 font-mono">
                          {new Date(act.created_at).toLocaleString()}
                        </span>
                      </div>

                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-purple-950 text-purple-300">
                        {act.activity_type}
                      </span>

                      <span className="text-xs text-slate-300 max-w-xs truncate">
                        {act.details}
                      </span>
                    </div>
                  ))}
                  {activities.length === 0 && (
                    <div className="p-8 text-center text-xs text-slate-400">
                      No portal activity recorded yet for {currentBusinessName}.
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Modal: Add Client to Portal */}
      {showAddClientModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-lg w-full p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-base font-bold text-white">
              Add Client to Portal
            </h3>
            <form onSubmit={handleCreateClient} className="space-y-3.5 text-xs">
              <div>
                <label className="font-semibold text-slate-200 block mb-1">Business Name *</label>
                <input
                  type="text"
                  required
                  value={newBizName}
                  onChange={(e) => setNewBizName(e.target.value)}
                  placeholder="Enter client business name"
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-200 block mb-1">Owner Name *</label>
                  <input
                    type="text"
                    required
                    value={newOwnerName}
                    onChange={(e) => setNewOwnerName(e.target.value)}
                    placeholder="Primary decision maker"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-200 block mb-1">Owner Email *</label>
                  <input
                    type="email"
                    required
                    value={newOwnerEmail}
                    onChange={(e) => setNewOwnerEmail(e.target.value)}
                    placeholder="owner@clientdomain.com"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="font-semibold text-slate-200 block mb-1">Phone (Optional)</label>
                  <input
                    type="tel"
                    value={newPhone}
                    onChange={(e) => setNewPhone(e.target.value)}
                    placeholder="(555) 123-4567"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-200 block mb-1">Monthly Retainer ($)</label>
                  <input
                    type="number"
                    min="0"
                    value={newRetainer}
                    onChange={(e) => setNewRetainer(e.target.value)}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-200 block mb-1">Access PIN (Optional)</label>
                  <input
                    type="password"
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value)}
                    placeholder="Optional PIN"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
              </div>

              <div>
                <label className="font-semibold text-slate-200 block mb-1.5">
                  Enrolled Services
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-3 rounded-xl bg-mca-void/40 border border-white/10">
                  {AVAILABLE_PORTAL_SERVICES.map((srv) => (
                    <label key={srv} className="flex items-center gap-2 text-[11px] text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newServices.includes(srv)}
                        onChange={() => handleToggleServiceOption(srv)}
                        className="rounded border-white/20 text-indigo-600"
                      />
                      <span>{srv}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowAddClientModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
                >
                  Create Client & Generate Invite Link
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Publish Report */}
      {showReportModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-lg w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Publish Monthly Report for {currentBusinessName}
            </h3>
            <form onSubmit={handlePublishReport} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold block mb-1">Report Title *</label>
                  <input
                    type="text"
                    required
                    value={repTitle}
                    onChange={(e) => setRepTitle(e.target.value)}
                    placeholder="e.g. Monthly Growth & Lead Report"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Period *</label>
                  <input
                    type="text"
                    required
                    value={repPeriod}
                    onChange={(e) => setRepPeriod(e.target.value)}
                    placeholder="e.g. October 2026"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label className="font-semibold block mb-1">Calls</label>
                  <input
                    type="number"
                    min="0"
                    value={repCalls}
                    onChange={(e) => setRepCalls(e.target.value)}
                    className="w-full p-2 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Inquiries</label>
                  <input
                    type="number"
                    min="0"
                    value={repInquiries}
                    onChange={(e) => setRepInquiries(e.target.value)}
                    className="w-full p-2 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Visitors</label>
                  <input
                    type="number"
                    min="0"
                    value={repTraffic}
                    onChange={(e) => setRepTraffic(e.target.value)}
                    className="w-full p-2 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Impressions</label>
                  <input
                    type="number"
                    min="0"
                    value={repImpressions}
                    onChange={(e) => setRepImpressions(e.target.value)}
                    className="w-full p-2 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
              </div>

              <div>
                <label className="font-semibold block mb-1">Executive Summary</label>
                <textarea
                  rows={3}
                  value={repSummary}
                  onChange={(e) => setRepSummary(e.target.value)}
                  placeholder="Summarize key performance gains and work delivered..."
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowReportModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold"
                >
                  Publish Report
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Upload Deliverable */}
      {showDeliverableModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Upload Deliverable for {currentBusinessName}
            </h3>
            <form onSubmit={handleCreateDeliverable} className="space-y-3 text-xs">
              <div>
                <label className="font-semibold block mb-1">Deliverable Title *</label>
                <input
                  type="text"
                  required
                  value={delTitle}
                  onChange={(e) => setDelTitle(e.target.value)}
                  placeholder="e.g. Updated Landing Page Wireframe"
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div>
                <label className="font-semibold block mb-1">Service Stream</label>
                <select
                  value={delService}
                  onChange={(e) => setDelService(e.target.value)}
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                >
                  {AVAILABLE_PORTAL_SERVICES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="font-semibold block mb-1">Summary</label>
                <textarea
                  rows={3}
                  value={delSummary}
                  onChange={(e) => setDelSummary(e.target.value)}
                  placeholder="Describe what was completed and what requires review..."
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowDeliverableModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
                >
                  Upload Deliverable
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Invite Client User */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Invite User to {currentBusinessName} Portal
            </h3>
            {inviteNotice ? (
              <div className="space-y-3">
                <div className="p-4 rounded-xl bg-emerald-950/50 text-emerald-200 text-xs break-all">
                  {inviteNotice}
                </div>
                <div className="flex justify-end">
                  <button
                    onClick={() => {
                      setInviteNotice(null);
                      setShowInviteModal(false);
                    }}
                    className="px-4 py-2 rounded-xl bg-purple-600 text-white text-xs font-bold"
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSendInvite} className="space-y-3 text-xs">
                <div>
                  <label className="font-semibold block mb-1">Full Name</label>
                  <input
                    type="text"
                    required
                    value={inviteName}
                    onChange={(e) => setInviteName(e.target.value)}
                    placeholder="Enter user's full name"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Email Address</label>
                  <input
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="user@clientdomain.com"
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
                <div>
                  <label className="font-semibold block mb-1">Assigned Role</label>
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as any)}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  >
                    <option value="Client Admin">Client Admin (Approvals, Requests, Campaigns)</option>
                    <option value="Client Owner">Client Owner (Full Org Access, Billing & Invoices)</option>
                    <option value="Client Member">Client Member (View Reports & Requests)</option>
                  </select>
                </div>
                <div className="flex items-center justify-end gap-2 pt-3">
                  <button
                    type="button"
                    onClick={() => setShowInviteModal(false)}
                    className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold"
                  >
                    Send Invitation
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Modal: Share Document */}
      {showAddDocModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Share Document with {currentBusinessName}
            </h3>
            <form onSubmit={handleAddDocument} className="space-y-3 text-xs">
              <div>
                <label className="font-semibold block mb-1">Document Title</label>
                <input
                  type="text"
                  required
                  value={newDocTitle}
                  onChange={(e) => setNewDocTitle(e.target.value)}
                  placeholder="e.g. Quarterly Strategy Audit"
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-semibold block mb-1">Category</label>
                  <select
                    value={newDocCategory}
                    onChange={(e) => setNewDocCategory(e.target.value as any)}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  >
                    <option value="Deliverables">Deliverables</option>
                    <option value="Reports">Reports</option>
                    <option value="Strategy Documents">Strategy Documents</option>
                    <option value="Contracts">Contracts</option>
                    <option value="Audit Documents">Audit Documents</option>
                    <option value="Shared Files">Shared Files</option>
                  </select>
                </div>
                <div>
                  <label className="font-semibold block mb-1">Visibility Level</label>
                  <select
                    value={newDocVisibility}
                    onChange={(e) => setNewDocVisibility(e.target.value as any)}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  >
                    <option value="Share with Client">Share with Client (Portal)</option>
                    <option value="Shared with Specific Client User">Specific User Only</option>
                    <option value="Internal Only">Internal Only (Hidden)</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="font-semibold block mb-1">Asset URL (Optional)</label>
                <input
                  type="text"
                  value={newDocUrl}
                  onChange={(e) => setNewDocUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowAddDocModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold"
                >
                  Confirm & Share
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Request Sign-Off / Approval */}
      {showNewApprovalModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Create Client Sign-Off Request
            </h3>
            <form onSubmit={handleCreateApproval} className="space-y-3 text-xs">
              <div>
                <label className="font-semibold block mb-1">Approval Item Title</label>
                <input
                  type="text"
                  required
                  value={approvalTitle}
                  onChange={(e) => setApprovalTitle(e.target.value)}
                  placeholder="e.g. Campaign Creative Approval"
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-semibold block mb-1">Category</label>
                  <select
                    value={approvalCategory}
                    onChange={(e) => setApprovalCategory(e.target.value as ClientApproval['category'])}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  >
                    <option value="Creative Concepts">Creative Concepts</option>
                    <option value="Website Changes">Website Changes</option>
                    <option value="Budget Recommendations">Budget Recommendations</option>
                    <option value="Marketing Strategy">Marketing Strategy</option>
                    <option value="Campaign Changes">Campaign Changes</option>
                    <option value="Documents">Documents</option>
                    <option value="Other Client Decisions">Other Client Decisions</option>
                  </select>
                </div>
                <div>
                  <label className="font-semibold block mb-1">Sign-Off Deadline</label>
                  <input
                    type="date"
                    value={approvalDeadline}
                    onChange={(e) => setApprovalDeadline(e.target.value)}
                    className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                  />
                </div>
              </div>
              <div>
                <label className="font-semibold block mb-1">Scope & Description</label>
                <textarea
                  rows={3}
                  value={approvalDesc}
                  onChange={(e) => setApprovalDesc(e.target.value)}
                  placeholder="Provide context on what the client is approving..."
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowNewApprovalModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold"
                >
                  Submit for Client Sign-Off
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Respond to Client Request */}
      {selectedRequestForResponse && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-mca-card dark:bg-slate-900 border border-white/10 rounded-xl max-w-lg w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-white">
              Manage Client Request: {selectedRequestForResponse.subject}
            </h3>
            <p className="text-xs text-slate-400">
              Submitted by {selectedRequestForResponse.submitted_by.name} ({selectedRequestForResponse.category})
            </p>

            <form onSubmit={handleUpdateReqStatus} className="space-y-3 text-xs">
              <div>
                <label className="font-semibold block mb-1">Update Status</label>
                <select
                  value={agencyResponseStatus}
                  onChange={(e) => setAgencyResponseStatus(e.target.value as any)}
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                >
                  <option value="Under Review">Under Review</option>
                  <option value="In Progress">In Progress (Assigned to Ops)</option>
                  <option value="Completed">Completed</option>
                  <option value="Closed">Closed</option>
                </select>
              </div>

              <div>
                <label className="font-semibold block mb-1">Agency Response Note (Visible to Client)</label>
                <textarea
                  rows={4}
                  value={agencyResponseText}
                  onChange={(e) => setAgencyResponseText(e.target.value)}
                  placeholder="Explain actions taken or timeline for completion..."
                  className="w-full p-2.5 rounded-xl border border-white/15 bg-mca-void/40 text-white"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setSelectedRequestForResponse(null)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:bg-mca-hover"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold"
                >
                  Save Status & Send Reply
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
