import React, { useState, useEffect, useCallback } from 'react';
import {
  Box,
  Typography,
  Card,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Button,
  Tabs,
  Tab,
  Chip,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  IconButton,
  Checkbox,
  TablePagination,
  Alert,
  CircularProgress,
  Tooltip,
  TextField,
} from '@mui/material';
import BlockIcon from '@mui/icons-material/Block';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import SmartToyIcon from '@mui/icons-material/SmartToy';
import PeopleIcon from '@mui/icons-material/People';
import AssignmentIndIcon from '@mui/icons-material/AssignmentInd';
import InviteMemberModal from './InviteMemberModal';

import { auth } from '../lib/firebase';
import { AppRole, ROLE_DISPLAY_TITLES } from '../utils/roleUtils.js';
import { hasPermission, permissionMatrixView } from '../utils/permissions.js';

interface User {
  id: number;
  displayName: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: AppRole;
  status: string;
  lastLoginAt: string | null;
  createdAt: string | null;
  inviteExpiresAt?: string | null;
  inviteExpired?: boolean;
  deactivatedAt?: string | null;
}

interface SeatUsage {
  used: number;
  limit: number | null;
  unlimited: boolean;
  remaining: number | null;
  planId: string;
  planName: string | null;
  subscriptionStatus: string;
  grandfathered: boolean;
}

interface TeamPerformanceData {
  members: any[];
  summary: {
    totalMembers: number;
    activeMembers: number;
    totalLeads: number;
    totalDeals: number;
    totalRevenue: number;
  };
}

interface AccessLog {
  id: string;
  userName: string;
  feature: string;
  action: string;
  timestamp: string;
}

interface Lead {
  id: number;
  lead_id: string;
  business_name: string;
  businessName?: string;
  gmb_status?: string;
  gmbLink?: string;
  gaps?: string[];
  marketingGaps?: string;
  lead_score?: number;
  opportunityScore?: number;
  estimated_retainer?: number;
  estRetainer?: number;
  owner?: string;
  assignedTo?: string;
  pipeline_stage?: string;
}

interface TeamPageProps {
  currentUserRole: AppRole;
}

// ── Always use Firebase token – never localStorage ──────────────────────────
async function getCurrentToken(): Promise<string> {
  try {
    return auth.currentUser ? await auth.currentUser.getIdToken() : '';
  } catch {
    return '';
  }
}

const SALES_ROLES = ['SDR', 'ACCOUNT_EXECUTIVE', 'APPOINTMENT_SETTER', 'OUTREACH_SPECIALIST', 'Sales', 'Account Manager'];

const TeamPage: React.FC<TeamPageProps> = ({ currentUserRole }) => {
  const [activeTab, setActiveTab] = useState(0);
  const [users, setUsers] = useState<User[]>([]);
  const [invites, setInvites] = useState<User[]>([]);
  const [seats, setSeats] = useState<SeatUsage | null>(null);
  const [teamError, setTeamError] = useState<string | null>(null);
  const [teamNotice, setTeamNotice] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteForm, setInviteForm] = useState({ email: '', firstName: '', lastName: '', role: 'SDR' });
  const [inviting, setInviting] = useState(false);
  const [performance, setPerformance] = useState<TeamPerformanceData | null>(null);
  const [logs, setLogs] = useState<AccessLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [selectedPeriod, setSelectedPeriod] = useState('This Month');
  // Compliance Controls (director-only, fetch on open/save only)
  const [compUserId, setCompUserId] = useState<string>('');
  const [compEnforced, setCompEnforced] = useState<Record<string, boolean> | null>(null);
  const [compLabels, setCompLabels] = useState<Record<string, string>>({});
  const [compReason, setCompReason] = useState('');
  const [compExpiry, setCompExpiry] = useState('');
  const [compMsg, setCompMsg] = useState<string | null>(null);
  const [compSaving, setCompSaving] = useState(false);
  const loadCompliance = useCallback(async (uid: string) => {
    setCompUserId(uid); setCompEnforced(null); setCompMsg(null);
    if (!uid) return;
    const token = await getCurrentToken();
    const res = await fetch(`/api/team/members/${uid}/compliance`, { headers: { Authorization: `Bearer ${token}` } });
    const d = await res.json().catch(() => ({}));
    if (res.ok) {
      setCompEnforced(d.compliance.enforced); setCompLabels(d.labels || {});
      setCompReason(d.compliance.reason || '');
      setCompExpiry(d.compliance.expiresAt ? String(d.compliance.expiresAt).slice(0, 10) : '');
      if (d.compliance.expired) setCompMsg('Previous exemption expired — all controls enforced again.');
    } else setCompMsg(d.error || 'Could not load compliance controls (Agency Director only).');
  }, []);
  const saveCompliance = useCallback(async () => {
    if (!compUserId || !compEnforced) return;
    setCompSaving(true);
    try {
      const token = await getCurrentToken();
      const res = await fetch(`/api/team/members/${compUserId}/compliance`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enforced: compEnforced, reason: compReason || null,
          expiresAt: compExpiry ? new Date(compExpiry).toISOString() : null }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) { setCompEnforced(d.compliance.enforced); setCompMsg('Saved. Change audit-logged.'); }
      else setCompMsg(d.error || 'Save failed.');
    } finally { setCompSaving(false); }
  }, [compUserId, compEnforced, compReason, compExpiry]);

  // Lead Assignment tab state
  const [assignLeads, setAssignLeads] = useState<Lead[]>([]);
  const [leadsLoading, setLeadsLoading] = useState(false);
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');
  const [selectedLeads, setSelectedLeads] = useState<string[]>([]);
  const [leadToReassign, setLeadToReassign] = useState<Lead | null>(null);
  const [newAssigneeId, setNewAssigneeId] = useState<string>('');
  const [assigning, setAssigning] = useState(false);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [assignSuccess, setAssignSuccess] = useState<string | null>(null);

  // Auto-assign config (Sophia by default, management-only toggle)
  const [sophiaAutoAssign, setSophiaAutoAssign] = useState(true);

  // Pagination
  const [memberPage, setMemberPage] = useState(0);
  const [memberRowsPerPage, setMemberRowsPerPage] = useState(10);
  const [performancePage, setPerformancePage] = useState(0);
  const [performanceRowsPerPage, setPerformanceRowsPerPage] = useState(10);
  const [leadsPage, setLeadsPage] = useState(0);
  const [leadsRowsPerPage, setLeadsRowsPerPage] = useState(20);
  const [leadsFilter, setLeadsFilter] = useState<'all' | 'sophia' | 'unassigned' | 'assigned'>('all');
  const [leadsSearch, setLeadsSearch] = useState('');

  // MCA-053: client gating mirrors the server permission matrix; the
  // API re-checks team.manage on every call.
  const canInvite = hasPermission(currentUserRole, 'team.manage');
  const isManagement = canInvite;
  const matrix = permissionMatrixView();
  const periods = ['Today', 'This Week', 'This Month', 'Last Month', 'All Time'];

  // ── Data fetching ────────────────────────────────────────────────────────
  const fetchUsers = useCallback(async () => {
    try {
      const token = await getCurrentToken();
      const response = await fetch('/api/team', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        setUsers(data.members || []);
        setInvites(data.invites || []);
        setSeats(data.seats || null);
        setTeamError(null);
      } else if (response.status === 403) {
        setUsers([]);
        setInvites([]);
        setSeats(null);
        setTeamError('Team management requires the team.manage permission (Agency Director or Sales Manager).');
      } else {
        setTeamError(data.error || 'Could not load the team.');
      }
    } catch (error) {
      console.error('Failed to fetch team:', error);
      setTeamError('Could not load the team. Check your connection and retry.');
    }
  }, []);

  const fetchPerformance = useCallback(async () => {
    try {
      const token = await getCurrentToken();
      const response = await fetch(`/api/team/performance?period=${encodeURIComponent(selectedPeriod)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setPerformance(data.performance || null);
      }
    } catch (error: any) {
      console.error('Failed to fetch performance:', error?.message || error);
    } finally {
      setLoading(false);
    }
  }, [selectedPeriod]);

  const fetchLeads = useCallback(async () => {
    setLeadsLoading(true);
    try {
      const token = await getCurrentToken();
      const res = await fetch('/api/leads?limit=500', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const d = await res.json();
        setAssignLeads(d.leads || []);
      }
    } catch (e) {
      console.error('Failed to fetch leads', e);
    } finally {
      setLeadsLoading(false);
    }
  }, []);

  const fetchLogs = useCallback(async () => {
    // No access-log API yet — show an honest empty state, never sample rows.
    setLogs([]);
  }, []);

  useEffect(() => {
    fetchUsers();
    fetchPerformance();
    fetchLogs();
  }, [fetchUsers, fetchPerformance, fetchLogs]);

  useEffect(() => {
    if (activeTab === 3) fetchLeads();
  }, [activeTab, fetchLeads]);

  // ── Lead assignment helpers ──────────────────────────────────────────────
  const getLeadOwner = (lead: Lead) => lead.owner || lead.assignedTo || '';
  const getLeadName = (lead: Lead) => lead.business_name || lead.businessName || '—';
  const getLeadScore = (lead: Lead) => lead.lead_score ?? lead.opportunityScore ?? '—';
  const getLeadRetainer = (lead: Lead) => lead.estimated_retainer ?? lead.estRetainer ?? 0;
  const getLeadId = (lead: Lead) => lead.id.toString();

  const isSophiaOwned = (lead: Lead) => {
    const o = getLeadOwner(lead).toLowerCase();
    return o.includes('sophia');
  };

  // Filtered leads for the assignment table
  const filteredAssignLeads = assignLeads.filter((l) => {
    const owner = getLeadOwner(l);
    if (leadsFilter === 'sophia' && !isSophiaOwned(l)) return false;
    if (leadsFilter === 'unassigned' && owner && !isSophiaOwned(l)) return false;
    if (leadsFilter === 'assigned' && (!owner || isSophiaOwned(l))) return false;
    if (leadsSearch.trim()) {
      const q = leadsSearch.toLowerCase();
      if (!getLeadName(l).toLowerCase().includes(q) && !owner.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const paginatedLeads = filteredAssignLeads.slice(leadsPage * leadsRowsPerPage, leadsPage * leadsRowsPerPage + leadsRowsPerPage);
  const paginatedLeadIds = paginatedLeads.map((l) => getLeadId(l));
  const selectedOnPageCount = paginatedLeadIds.filter((id) => selectedLeads.includes(id)).length;
  const allPageLeadsSelected = paginatedLeads.length > 0 && selectedOnPageCount === paginatedLeads.length;
  const somePageLeadsSelected = selectedOnPageCount > 0 && selectedOnPageCount < paginatedLeads.length;
  const unassignedCount = assignLeads.filter((l) => !getLeadOwner(l) || isSophiaOwned(l)).length;
  const sophiaCount = assignLeads.filter(isSophiaOwned).length;
  const assignedCount = assignLeads.filter((l) => getLeadOwner(l) && !isSophiaOwned(l)).length;
  const salesMembers = users.filter((u) => SALES_ROLES.includes(u.role as string));

  const handleAssignLead = async (leadId: string, memberId: string) => {
    console.log('[DEBUG] handleAssignLead called with leadId:', leadId, 'memberId:', memberId);
    try {
      const token = await getCurrentToken();
      const response = await fetch(`/api/leads/${leadId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ assigned_user: { id: Number(memberId) } }),
      });
      const data = await response.json();
      console.log('[DEBUG] handleAssignLead API response:', data);
      if (!response.ok) {
        setAssignError(data.error || 'Failed to assign lead');
        return false;
      }
      return true;
    } catch (e: any) {
      console.error('Network error', e);
      setAssignError(e.message || 'Network error');
      return false;
    }
  };

  const handleBulkAssign = async () => {
    if (!selectedMemberId || selectedLeads.length === 0) return;
    setAssigning(true);
    setAssignError(null);
    setAssignSuccess(null);
    try {
      const token = await getCurrentToken();
      const response = await fetch('/api/leads/reassign-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ leadIds: selectedLeads, targetMemberId: Number(selectedMemberId) }),
      });
      const data = await response.json();
      if (!response.ok) {
        setAssignError(data.error || 'Failed to assign leads');
        return;
      }
      setAssignSuccess(`Successfully assigned ${selectedLeads.length} leads.`);
      setSelectedLeads([]);
      setSelectedMemberId('');
      await fetchLeads();
    } catch (e: any) {
      setAssignError(e.message || 'Network error during assignment');
    } finally {
      setAssigning(false);
    }
  };

  const handleReassignConfirm = async () => {
    if (!leadToReassign || !newAssigneeId) return;
    setAssigning(true);
    setAssignError(null);
    const ok = await handleAssignLead(getLeadId(leadToReassign), newAssigneeId);
    setAssigning(false);
    if (ok) {
      setLeadToReassign(null);
      setNewAssigneeId('');
      await fetchLeads();
    }
  };

  // ── Role / status helpers ────────────────────────────────────────────────
  const teamCall = async (path: string, method: string, body?: any) => {
    const token = await getCurrentToken();
    const response = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      setTeamNotice(null);
      setTeamError(data.error || 'Team action failed.');
      return null;
    }
    setTeamError(null);
    return data;
  };

  const handleRoleChange = async (userId: number, newRole: string) => {
    const data = await teamCall(`/api/team/members/${userId}/role`, 'PATCH', { role: newRole });
    if (data) {
      setTeamNotice(`Role updated to ${ROLE_DISPLAY_TITLES[newRole as AppRole] || newRole}.`);
      fetchUsers();
    }
  };

  const handleStatusChange = async (userId: number, newStatus: string) => {
    const data = await teamCall(`/api/team/members/${userId}/status`, 'PATCH', { status: newStatus });
    if (data) {
      setTeamNotice(newStatus === 'active' ? 'Member reactivated.' : 'Member suspended.');
      fetchUsers();
    }
  };

  const handleRemoveMember = async (user: User) => {
    if (!window.confirm(`Remove ${user.displayName} (${user.email}) from the team? They will lose access immediately. Their history is kept.`)) return;
    const data = await teamCall(`/api/team/members/${user.id}`, 'DELETE');
    if (data) {
      setTeamNotice(`${user.displayName} removed from the team.`);
      fetchUsers();
    }
  };

  const handleResendInvite = async (invite: User) => {
    const data = await teamCall(`/api/team/invites/${invite.id}/resend`, 'POST');
    if (data) {
      setInviteLink(data.inviteLink || null);
      setTeamNotice(`New invite link created for ${invite.email}. The previous link no longer works.`);
      fetchUsers();
    }
  };

  const handleRevokeInvite = async (invite: User) => {
    if (!window.confirm(`Revoke the pending invite for ${invite.email}?`)) return;
    const data = await teamCall(`/api/team/invites/${invite.id}/revoke`, 'POST');
    if (data) {
      setTeamNotice(`Invite for ${invite.email} revoked.`);
      fetchUsers();
    }
  };

  const handleInviteSubmit = async () => {
    if (!inviteForm.email.trim()) {
      setTeamError('Enter the invitee email address.');
      return;
    }
    setInviting(true);
    const data = await teamCall('/api/team/invite', 'POST', {
      email: inviteForm.email.trim(),
      firstName: inviteForm.firstName.trim(),
      lastName: inviteForm.lastName.trim(),
      role: inviteForm.role,
    });
    setInviting(false);
    if (data) {
      setInviteLink(data.inviteLink || null);
      setTeamNotice(`Invite created for ${inviteForm.email.trim()}. Share the link below — no email is sent automatically.`);
      setInviteForm({ email: '', firstName: '', lastName: '', role: 'SDR' });
      fetchUsers();
    }
  };

  const getStatusColor = (status: string) => {
    if (status === 'active') return 'success';
    if (status === 'invited') return 'warning';
    if (status === 'suspended') return 'error';
    return 'default';
  };

  const formatDate = (date: string | null) => {
    if (!date) return 'Never';
    return new Date(date).toLocaleDateString();
  };

  // ── Render ───────────────────────────────────────────────────────────────
  return (
    <Box sx={{ p: 3 }}>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3 }}>
        <Typography variant="h4">Team Management</Typography>
        <Button variant="contained" onClick={() => setInviteModalOpen(true)} disabled={!canInvite}>
          Invite Member
        </Button>
      </Box>

      <Card sx={{ mb: 3 }}>
        <Tabs value={activeTab} onChange={(e, v) => setActiveTab(v)}>
          <Tab label="Members" />
          <Tab label="Performance" />
          <Tab label="Access Logs" />
          <Tab label="Lead Assignment" />
          <Tab label="Permissions" />
          <Tab label="Compliance Controls" />
        </Tabs>
      </Card>

      {/* ─── TAB 0: MEMBERS ─────────────────────────────────────────────── */}
      {activeTab === 0 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {teamError && <Alert severity="error" onClose={() => setTeamError(null)}>{teamError}</Alert>}
          {teamNotice && <Alert severity="success" onClose={() => setTeamNotice(null)}>{teamNotice}</Alert>}
          {inviteLink && (
            <Alert severity="info" onClose={() => setInviteLink(null)}>
              Invite link (valid 72 hours, share it with the invitee):{' '}
              <strong>{`${window.location.origin}${inviteLink}`}</strong>
            </Alert>
          )}
          {seats && (
            <Alert severity={seats.limit != null && seats.remaining === 0 ? 'warning' : 'info'}>
              Seats: {seats.used} in use
              {seats.unlimited
                ? ` — unlimited on the ${seats.planName || seats.planId} plan${seats.grandfathered ? ' (grandfathered)' : ''}.`
                : ` of ${seats.limit} on the ${seats.planName || seats.planId} plan (${seats.remaining} remaining).`}
              {' '}Active members and pending invites count as seats; suspended/removed members and expired invites do not.
            </Alert>
          )}

          {canInvite && (
            <Card sx={{ p: 2 }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1.5 }}>Invite a team member</Typography>
              <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
                <TextField size="small" label="Email" type="email" value={inviteForm.email}
                  onChange={(e) => setInviteForm({ ...inviteForm, email: e.target.value })} sx={{ minWidth: 240 }} />
                <TextField size="small" label="First name" value={inviteForm.firstName}
                  onChange={(e) => setInviteForm({ ...inviteForm, firstName: e.target.value })} />
                <TextField size="small" label="Last name" value={inviteForm.lastName}
                  onChange={(e) => setInviteForm({ ...inviteForm, lastName: e.target.value })} />
                <FormControl size="small" sx={{ minWidth: 200 }}>
                  <InputLabel>Role</InputLabel>
                  <Select label="Role" value={inviteForm.role}
                    onChange={(e) => setInviteForm({ ...inviteForm, role: e.target.value })}>
                    {Object.entries(ROLE_DISPLAY_TITLES).map(([value, label]) => (
                      <MenuItem key={value} value={value}>{label}</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <Button variant="contained" onClick={handleInviteSubmit} disabled={inviting || !inviteForm.email.trim()}>
                  {inviting ? 'Inviting…' : 'Send invite'}
                </Button>
              </Box>
              <Typography variant="caption" color="text.secondary">
                Creates a 72-hour invite link to share manually. The invitee must sign in with a verified
                email matching the invite to claim it.
              </Typography>
            </Card>
          )}

          <Card>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>Name</TableCell>
                  <TableCell>Email</TableCell>
                  <TableCell>Role</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Last Login</TableCell>
                  <TableCell>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {users.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      {canInvite ? 'No members yet.' : 'You do not have permission to view the team list.'}
                    </TableCell>
                  </TableRow>
                )}
                {users
                  .slice(memberPage * memberRowsPerPage, memberPage * memberRowsPerPage + memberRowsPerPage)
                  .map((user) => (
                    <TableRow key={user.id}>
                      <TableCell>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          {user.displayName}
                          <Chip label={ROLE_DISPLAY_TITLES[user.role] || user.role} size="small" color="primary" variant="outlined" />
                          {user.deactivatedAt && <Chip label="removed" size="small" color="error" variant="outlined" />}
                        </Box>
                      </TableCell>
                      <TableCell>{user.email}</TableCell>
                      <TableCell>
                        <FormControl size="small" sx={{ minWidth: 200 }}>
                          <Select
                            value={user.role}
                            onChange={(e) => handleRoleChange(user.id, e.target.value)}
                            disabled={user.status === 'suspended' || !canInvite}
                          >
                            {Object.entries(ROLE_DISPLAY_TITLES).map(([value, label]) => (
                              <MenuItem key={value} value={value}>{label}</MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                      </TableCell>
                      <TableCell>
                        <Chip label={user.status} color={getStatusColor(user.status) as any} size="small" />
                      </TableCell>
                      <TableCell>{formatDate(user.lastLoginAt)}</TableCell>
                      <TableCell>
                        <Tooltip title={user.status === 'active' ? 'Suspend member' : 'Reactivate member'}>
                          <span>
                            <IconButton
                              size="small"
                              onClick={() => handleStatusChange(user.id, user.status === 'active' ? 'suspended' : 'active')}
                              disabled={!canInvite}
                            >
                              {user.status === 'active' ? <BlockIcon fontSize="small" /> : <CheckCircleIcon fontSize="small" color="success" />}
                            </IconButton>
                          </span>
                        </Tooltip>
                        {canInvite && !user.deactivatedAt && (
                          <Button size="small" variant="outlined" color="error" onClick={() => handleRemoveMember(user)} sx={{ ml: 1, fontSize: '0.7rem', py: 0.3 }}>
                            Remove
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
            <TablePagination
              rowsPerPageOptions={[5, 10, 25]}
              component="div"
              count={users.length}
              rowsPerPage={memberRowsPerPage}
              page={memberPage}
              onPageChange={(e, pg) => setMemberPage(pg)}
              onRowsPerPageChange={(e) => { setMemberRowsPerPage(parseInt(e.target.value, 10)); setMemberPage(0); }}
            />
          </Card>

          <Card>
            <Box sx={{ p: 2, pb: 0 }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Pending invites</Typography>
            </Box>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>Email</TableCell>
                  <TableCell>Role</TableCell>
                  <TableCell>Expires</TableCell>
                  <TableCell>Actions</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {invites.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} align="center" sx={{ py: 3, color: 'text.secondary' }}>
                      No pending invites.
                    </TableCell>
                  </TableRow>
                )}
                {invites.map((invite) => (
                  <TableRow key={invite.id}>
                    <TableCell>{invite.email}</TableCell>
                    <TableCell>{ROLE_DISPLAY_TITLES[invite.role] || invite.role}</TableCell>
                    <TableCell>
                      {invite.inviteExpiresAt ? new Date(invite.inviteExpiresAt).toLocaleString() : '—'}
                      {invite.inviteExpired && <Chip label="expired" size="small" color="warning" sx={{ ml: 1 }} />}
                    </TableCell>
                    <TableCell>
                      {canInvite && (
                        <>
                          <Button size="small" variant="outlined" onClick={() => handleResendInvite(invite)} sx={{ fontSize: '0.7rem', py: 0.3 }}>
                            Resend
                          </Button>
                          <Button size="small" variant="outlined" color="error" onClick={() => handleRevokeInvite(invite)} sx={{ ml: 1, fontSize: '0.7rem', py: 0.3 }}>
                            Revoke
                          </Button>
                        </>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </Box>
      )}

      {/* ─── TAB 1: PERFORMANCE ─────────────────────────────────────────── */}
      {activeTab === 1 && performance && (
        <>
          <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 2 }}>
            <FormControl size="small" sx={{ minWidth: 150 }}>
              <InputLabel>Period</InputLabel>
              <Select value={selectedPeriod} label="Period" onChange={(e) => setSelectedPeriod(e.target.value)}>
                {periods.map((p) => <MenuItem key={p} value={p}>{p}</MenuItem>)}
              </Select>
            </FormControl>
          </Box>
          <Card sx={{ mb: 3 }}>
            <Box sx={{ p: 2, display: 'flex', gap: 3, flexWrap: 'wrap' }}>
              {[
                { label: 'Total Members', value: performance.summary?.totalMembers ?? 0 },
                { label: 'Active Members', value: performance.summary?.activeMembers ?? 0 },
                { label: 'Total Leads', value: performance.summary?.totalLeads ?? 0 },
                { label: 'Closed Deals', value: performance.summary?.totalDeals ?? 0 },
                { label: 'Total Revenue', value: `$${(performance.summary?.totalRevenue ?? 0).toLocaleString()}` },
              ].map((s) => (
                <Box key={s.label}>
                  <Typography variant="h6">{s.value}</Typography>
                  <Typography variant="body2" color="text.secondary">{s.label}</Typography>
                </Box>
              ))}
            </Box>
          </Card>
          <Card>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>Member</TableCell>
                  <TableCell>Role</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Last Login</TableCell>
                  <TableCell>Assigned Leads</TableCell>
                  <TableCell>Contacted</TableCell>
                  <TableCell>Appointments</TableCell>
                  <TableCell>Won</TableCell>
                  <TableCell>Conversion</TableCell>
                  <TableCell>Calls</TableCell>
                  <TableCell>Talk Time</TableCell>
                  <TableCell>SMS</TableCell>
                  <TableCell>MRR</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {performance.members
                  ?.slice(performancePage * performanceRowsPerPage, performancePage * performanceRowsPerPage + performanceRowsPerPage)
                  .map((member: any, index: number) => (
                    <TableRow key={member.id || index}>
                      <TableCell>{member.firstName} {member.lastName}</TableCell>
                      <TableCell>{ROLE_DISPLAY_TITLES[member.role as AppRole] || member.role}</TableCell>
                      <TableCell>{member.status}</TableCell>
                      <TableCell>{formatDate(member.lastLogin)}</TableCell>
                      <TableCell>{member.assignedLeads}</TableCell>
                      <TableCell>{member.contacted}</TableCell>
                      <TableCell>{member.appointments}</TableCell>
                      <TableCell>{member.won}</TableCell>
                      <TableCell>{member.conversion}%</TableCell>
                      <TableCell>{member.calls}</TableCell>
                      <TableCell>{Math.round(member.talkTime)} min</TableCell>
                      <TableCell>{member.sms}</TableCell>
                      <TableCell>${member.mrr?.toLocaleString()}</TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
            <TablePagination
              rowsPerPageOptions={[5, 10, 25]}
              component="div"
              count={performance.members?.length || 0}
              rowsPerPage={performanceRowsPerPage}
              page={performancePage}
              onPageChange={(e, p) => setPerformancePage(p)}
              onRowsPerPageChange={(e) => { setPerformanceRowsPerPage(parseInt(e.target.value, 10)); setPerformancePage(0); }}
            />
          </Card>
        </>
      )}

      {/* ─── TAB 2: ACCESS LOGS ─────────────────────────────────────────── */}
      {activeTab === 2 && (
        <Card>
          <Table>
            <TableHead>
              <TableRow>
                <TableCell>User</TableCell>
                <TableCell>Feature</TableCell>
                <TableCell>Action</TableCell>
                <TableCell>Timestamp</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {logs.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4}>No access logs available yet.</TableCell>
                </TableRow>
              )}
              {logs.map((log, index) => (
                <TableRow key={log.id || index}>
                  <TableCell>{log.userName}</TableCell>
                  <TableCell>{log.feature}</TableCell>
                  <TableCell>{log.action}</TableCell>
                  <TableCell>{new Date(log.timestamp).toLocaleString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {/* ─── TAB 3: LEAD ASSIGNMENT ─────────────────────────────────────── */}
      {activeTab === 3 && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>

          {/* ── Sophia Auto-Assign Config (Management only) ── */}
          {isManagement && (
            <Card sx={{ p: 2, background: 'linear-gradient(135deg, #1a1040 0%, #0d1117 100%)', border: '1px solid #4c1d95' }}>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                  <SmartToyIcon sx={{ color: '#a78bfa' }} />
                  <Box>
                    <Typography variant="subtitle1" sx={{ color: '#e9d5ff', fontWeight: 700 }}>
                      Sophia Auto-Assignment
                    </Typography>
                    <Typography variant="caption" sx={{ color: '#a78bfa' }}>
                      Management control — every new lead auto-assigned to Sophia (AI Sales Rep)
                    </Typography>
                  </Box>
                </Box>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <Box sx={{ display: 'flex', gap: 1 }}>
                    <Chip icon={<SmartToyIcon />} label={`${sophiaCount} with Sophia`} sx={{ bgcolor: '#4c1d95', color: '#e9d5ff' }} size="small" />
                    <Chip icon={<PeopleIcon />} label={`${assignedCount} assigned to team`} color="success" size="small" />
                    <Chip label={`${unassignedCount} in queue`} color="warning" size="small" />
                  </Box>
                  <Tooltip title={sophiaAutoAssign ? 'Sophia auto-assigns all new leads. Click to disable.' : 'New leads go to pool. Click to enable Sophia.'}>
                    <Button
                      variant={sophiaAutoAssign ? 'contained' : 'outlined'}
                      size="small"
                      color={sophiaAutoAssign ? 'secondary' : 'inherit'}
                      onClick={() => setSophiaAutoAssign(!sophiaAutoAssign)}
                      startIcon={<SmartToyIcon />}
                    >
                      {sophiaAutoAssign ? 'Sophia ON' : 'Sophia OFF'}
                    </Button>
                  </Tooltip>
                </Box>
              </Box>
              {sophiaAutoAssign && (
                <Alert severity="info" sx={{ mt: 1.5, fontSize: '0.75rem' }}>
                  All new leads are auto-assigned to <strong>Sophia (AI Sales Rep)</strong>.
                  Use the table below to bulk-reassign batches to your sales team. Only management (Agency Director / Sales Manager) can change this setting.
                </Alert>
              )}
            </Card>
          )}

          {/* ── Bulk Assign Controls ── */}
          <Card sx={{ p: 2 }}>
            <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap', mb: 2 }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 700, minWidth: 120 }}>
                Bulk Reassign
              </Typography>
              <FormControl size="small" sx={{ minWidth: 260 }}>
                <InputLabel>Assign to Sales Member</InputLabel>
                <Select
                  value={selectedMemberId}
                  label="Assign to Sales Member"
                  onChange={(e) => setSelectedMemberId(e.target.value as string)}
                >
                  <MenuItem value=""><em>— Select member —</em></MenuItem>
                  {salesMembers.map((u) => (
                    <MenuItem key={u.id} value={String(u.id)}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <AssignmentIndIcon fontSize="small" />
                        {u.displayName} ({u.role})
                      </Box>
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              <Button
                variant="contained"
                color="primary"
                disabled={selectedLeads.length === 0 || !selectedMemberId || assignLeads.length === 0 || assignLeads.length === 0}
                startIcon={assignLeads.length === 0 ? <CircularProgress size={14} color="inherit" /> : <AssignmentIndIcon />}
                onClick={handleBulkAssign}
              >
                {assignLeads.length === 0 ? 'Assigning…' : `Assign ${selectedLeads.length || ''} Leads`}
              </Button>
              {selectedLeads.length > 0 && (
                <Typography variant="caption" color="text.secondary">
                  {selectedLeads.length} lead{selectedLeads.length !== 1 ? 's' : ''} selected
                </Typography>
              )}
            </Box>

            {assignError && <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setAssignError(null)}>{assignError}</Alert>}
            {assignSuccess && <Alert severity="success" sx={{ mb: 1.5 }} onClose={() => setAssignSuccess(null)}>{assignSuccess}</Alert>}

            {/* Filter + search bar */}
            <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
              {(['all', 'sophia', 'assigned', 'unassigned'] as const).map((f) => (
                <Chip
                  key={f}
                  label={f === 'all' ? `All (${assignLeads.length})` : f === 'sophia' ? `Sophia (${sophiaCount})` : f === 'assigned' ? `Team (${assignedCount})` : `Unassigned (${unassignedCount})`}
                  onClick={() => { setLeadsFilter(f); setLeadsPage(0); setSelectedLeads([]); }}
                  color={leadsFilter === f ? 'primary' : 'default'}
                  variant={leadsFilter === f ? 'filled' : 'outlined'}
                  size="small"
                  clickable
                />
              ))}
              <input
                type="text"
                placeholder="Search leads or owner…"
                value={leadsSearch}
                onChange={(e) => { setLeadsSearch(e.target.value); setLeadsPage(0); setSelectedLeads([]); }}
                style={{ marginLeft: 'auto', padding: '4px 10px', borderRadius: 6, border: '1px solid #444', background: '#1e293b', color: '#e2e8f0', fontSize: 12, width: 220 }}
               aria-label="Search leads or owner"/>
              {leadsLoading && <CircularProgress size={18} />}
            </Box>

            <Box sx={{ maxHeight: '55vh', overflowY: 'auto' }}>
              <Table stickyHeader size="small">
                <TableHead>
                  <TableRow>
                    <TableCell padding="checkbox">
                      <Checkbox
                        indeterminate={somePageLeadsSelected}
                        checked={allPageLeadsSelected}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedLeads((prev) => Array.from(new Set([...prev, ...paginatedLeadIds])));
                          } else {
                            const pageIdSet = new Set(paginatedLeadIds);
                            setSelectedLeads((prev) => prev.filter((id) => !pageIdSet.has(id)));
                          }
                        }}
                      />
                    </TableCell>
                    <TableCell>Business Name</TableCell>
                    <TableCell>GMB Status</TableCell>
                    <TableCell>Score</TableCell>
                    <TableCell>Est. Retainer</TableCell>
                    <TableCell>Assigned To</TableCell>
                    <TableCell>Actions</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {paginatedLeads.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                        {leadsLoading ? 'Loading leads…' : 'No leads match current filter.'}
                      </TableCell>
                    </TableRow>
                  ) : (
                    paginatedLeads.map((lead: Lead, index: number) => {
                      const leadId = getLeadId(lead);
                      const owner = getLeadOwner(lead);
                      const isSophia = isSophiaOwned(lead);
                      return (
                        <TableRow key={leadId || index} hover>
                          <TableCell padding="checkbox">
                            <Checkbox
                              checked={selectedLeads.includes(leadId)}
                              onChange={(e) => {
                                setSelectedLeads(e.target.checked
                                  ? [...selectedLeads, leadId]
                                  : selectedLeads.filter((id) => id !== leadId)
                                );
                              }}
                            />
                          </TableCell>
                          <TableCell sx={{ fontWeight: 600, maxWidth: 200 }}>
                            <Tooltip title={getLeadName(lead)}>
                              <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }}>
                                {getLeadName(lead)}
                              </span>
                            </Tooltip>
                          </TableCell>
                          <TableCell>
                            {lead.gmb_status || lead.gmbLink || '—'}
                          </TableCell>
                          <TableCell>{getLeadScore(lead)}</TableCell>
                          <TableCell>${Number(getLeadRetainer(lead)).toLocaleString()}/mo</TableCell>
                          <TableCell>
                            <Chip
                              label={owner || 'Unassigned'}
                              size="small"
                              icon={isSophia ? <SmartToyIcon fontSize="small" /> : undefined}
                              color={isSophia ? 'secondary' : owner ? 'success' : 'warning'}
                              variant={isSophia ? 'filled' : 'outlined'}
                              sx={{ fontSize: '0.7rem', maxWidth: 160 }}
                            />
                          </TableCell>
                          <TableCell>
                            {isManagement && (
                              <Button size="small" variant="outlined" onClick={() => { setLeadToReassign(lead); setNewAssigneeId(''); }}>
                                Reassign
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </Box>
            <TablePagination
              rowsPerPageOptions={[10, 20, 50, 100]}
              component="div"
              count={filteredAssignLeads.length}
              rowsPerPage={leadsRowsPerPage}
              page={leadsPage}
              onPageChange={(e, p) => { setLeadsPage(p); setSelectedLeads([]); }}
              onRowsPerPageChange={(e) => { setLeadsRowsPerPage(parseInt(e.target.value, 10)); setLeadsPage(0); setSelectedLeads([]); }}
            />
          </Card>
        </Box>
      )}

      {/* ─── TAB 4: PERMISSION MATRIX ───────────────────────────────────── */}
      {activeTab === 4 && (
        <Card sx={{ overflowX: 'auto' }}>
          <Box sx={{ p: 2, pb: 0 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Permission matrix</Typography>
            <Typography variant="body2" color="text.secondary">
              Enforced server-side on team, billing, sender, audit, export and delete routes.
              Your role: {ROLE_DISPLAY_TITLES[currentUserRole] || currentUserRole}.
            </Typography>
          </Box>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Permission</TableCell>
                {matrix.roles.map((r) => (
                  <TableCell key={r.role} align="center">{r.label}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {matrix.permissions.map((perm) => (
                <TableRow key={perm.id}>
                  <TableCell>{perm.label} <Typography variant="caption" color="text.secondary">({perm.id})</Typography></TableCell>
                  {matrix.roles.map((r) => (
                    <TableCell key={r.role} align="center">
                      {r.permissions.includes(perm.id) ? '✓' : '—'}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {activeTab === 5 && (
        <Card sx={{ p: 2 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Compliance Controls</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Select a staff user, then Give/Remove each function. <strong>ON = enforced</strong> (default),
            <strong> OFF = exempt</strong> for sends/calls initiated by that user. Agency Director only; every change and bypass is audit-logged.
          </Typography>
          <Alert severity="warning" sx={{ mb: 2 }}>
            Hard blocks always remain, even when OFF: opt-out/STOP, revoked/expired consent,
            do-not-contact/suppression, sender registry, anti-duplicate guard, plan caps.
          </Alert>
          {compMsg && <Alert severity="info" sx={{ mb: 2 }} onClose={() => setCompMsg(null)}>{compMsg}</Alert>}
          <FormControl fullWidth sx={{ mb: 2 }}>
            <InputLabel>Staff user</InputLabel>
            <Select value={compUserId} label="Staff user" onChange={(e) => loadCompliance(e.target.value as string)}>
              <MenuItem value=""><em>— Select staff user —</em></MenuItem>
              {users.map((u) => (
                <MenuItem key={u.id} value={String(u.id)}>{u.displayName} ({u.email} · {u.role})</MenuItem>
              ))}
            </Select>
          </FormControl>
          {compEnforced && (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {Object.keys(compLabels).map((flag) => (
                <Box key={flag} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
                  <Typography variant="body2">{compLabels[flag]}</Typography>
                  <Button size="small" variant={compEnforced[flag] ? 'contained' : 'outlined'}
                    color={compEnforced[flag] ? 'success' : 'warning'}
                    onClick={() => setCompEnforced({ ...compEnforced, [flag]: !compEnforced[flag] })}>
                    {compEnforced[flag] ? 'ON — enforced (Remove)' : 'OFF — exempt (Give)'}
                  </Button>
                </Box>
              ))}
              <TextField label="Reason (optional)" value={compReason} onChange={(e) => setCompReason(e.target.value)} fullWidth sx={{ mt: 1 }} />
              <TextField label="Expiry date (optional)" type="date"
                value={compExpiry} onChange={(e) => setCompExpiry(e.target.value)} fullWidth />
              <Button variant="contained" disabled={compSaving} onClick={saveCompliance}>
                {compSaving ? 'Saving…' : 'Save compliance controls'}
              </Button>
            </Box>
          )}
        </Card>
      )}

      {/* ── Invite Modal ──────────────────────────────────────────────────── */}
      <InviteMemberModal
        open={inviteModalOpen}
        onClose={() => setInviteModalOpen(false)}
        onSuccess={() => { fetchUsers(); setInviteModalOpen(false); }}
      />

      {/* ── Reassign Dialog ───────────────────────────────────────────────── */}
      {leadToReassign && (
        <Box sx={{ position: 'fixed', inset: 0, bgcolor: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1300 }}>
          <Card sx={{ p: 3, width: 420, maxWidth: '95vw' }}>
            <Typography variant="h6" sx={{ mb: 0.5 }}>Reassign Lead</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              {getLeadName(leadToReassign)} → currently assigned to <strong>{getLeadOwner(leadToReassign) || 'nobody'}</strong>
            </Typography>
            {assignError && <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setAssignError(null)}>{assignError}</Alert>}
            <FormControl fullWidth sx={{ mt: 1 }}>
              <InputLabel>New Assignee</InputLabel>
              <Select value={newAssigneeId} onChange={(e) => setNewAssigneeId(e.target.value as string)} label="New Assignee">
                <MenuItem value=""><em>— Select member —</em></MenuItem>
                {salesMembers.map((u) => (
                  <MenuItem key={u.id} value={String(u.id)}>
                    {u.displayName} ({u.role})
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            <Box sx={{ mt: 3, display: 'flex', justifyContent: 'flex-end', gap: 2 }}>
              <Button onClick={() => { setLeadToReassign(null); setAssignError(null); }}>Cancel</Button>
              <Button
                variant="contained"
                disabled={!newAssigneeId || assignLeads.length === 0}
                startIcon={assignLeads.length === 0 ? <CircularProgress size={14} color="inherit" /> : undefined}
                onClick={handleReassignConfirm}
              >
                {assignLeads.length === 0 ? 'Saving…' : 'Confirm Reassign'}
              </Button>
            </Box>
          </Card>
        </Box>
      )}
    </Box>
  );
};

export default TeamPage;
