import React, { useState, useEffect } from 'react';
import {
  MessageSquare,
  Send,
  ShieldCheck,
  CheckCheck,
  CheckCircle,
} from 'lucide-react';
import { ClientMessage, ClientPortalUser, MessageCategory } from '../../types/clientPortal';
import { sendClientMessage, StoredClientMessage } from '../../services/clientPortalService';

interface ClientMessagingViewProps {
  messages: ClientMessage[];
  currentUser: ClientPortalUser;
  businessName: string;
  onRefresh: () => void;
}

export const ClientMessagingView: React.FC<ClientMessagingViewProps> = ({
  messages,
  currentUser,
  businessName,
  onRefresh,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [composerCategory, setComposerCategory] = useState<MessageCategory>('General');
  const [messageContent, setMessageContent] = useState('');
  const [messageSubject, setMessageSubject] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [sentNotice, setSentNotice] = useState(false);
  const [localMessages, setLocalMessages] = useState<StoredClientMessage[]>(messages);

  useEffect(() => {
    setLocalMessages(messages);
  }, [messages]);

  const categories: MessageCategory[] = [
    'General',
    'Service Question',
    'Support',
    'Strategy',
    'Billing',
    'Urgent',
  ];

  const filteredMessages = localMessages.filter((m) => {
    if (selectedCategory === 'All') return true;
    return m.category === selectedCategory;
  });

  const handleSend = () => {
    if (!messageContent.trim() || isSending) return;

    setIsSending(true);
    const created = sendClientMessage(currentUser.client_id, currentUser, {
      category: composerCategory,
      subject: messageSubject.trim() || `${composerCategory} Inquiry`,
      content: messageContent.trim(),
    });

    setLocalMessages((prev) => [...prev, created]);
    setMessageContent('');
    setMessageSubject('');
    setIsSending(false);
    setSentNotice(true);
    onRefresh();
  };

  const getCategoryBadge = (cat: MessageCategory) => {
    switch (cat) {
      case 'Urgent':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-950/50 text-rose-300 border border-rose-800/50">
            Urgent
          </span>
        );
      case 'Strategy':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-950/50 text-purple-300 border border-purple-800/50">
            Strategy
          </span>
        );
      case 'Billing':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-950/50 text-amber-300 border border-amber-800/50">
            Billing
          </span>
        );
      default:
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-950/50 text-indigo-300 border border-indigo-800/50">
            {cat}
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-mca-card dark:bg-slate-900 p-6 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-950/50 text-emerald-300 border border-emerald-800/50 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" />
              Direct Client Channel
            </span>
          </div>
          <h2 className="text-xl font-bold text-white">
            Client Communication Center
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Direct communication between {businessName} and the Marketing Charm Agency account team.
          </p>
        </div>

        {/* Category Filter Pills */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          <button
            onClick={() => setSelectedCategory('All')}
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
              selectedCategory === 'All'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'bg-mca-hover dark:bg-slate-800 text-slate-400 hover:bg-slate-700'
            }`}
          >
            All
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              onClick={() => setSelectedCategory(cat)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors ${
                selectedCategory === cat
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'bg-mca-hover dark:bg-slate-800 text-slate-400 hover:bg-slate-700'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {sentNotice && (
        <div className="p-4 rounded-xl bg-emerald-950/50 border border-emerald-800/60 text-emerald-200 text-xs flex items-center gap-2.5">
          <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>
            Your message has been sent. Your account manager typically responds within 1 business day.
          </span>
        </div>
      )}

      {/* Messages Thread Container */}
      <div className="bg-mca-card dark:bg-slate-900 rounded-xl border border-white/10 dark:border-slate-800 shadow-sm overflow-hidden flex flex-col h-[520px]">
        {/* Message Feed */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {filteredMessages.map((msg) => {
            const isClient = msg.sender_type === 'client';
            return (
              <div
                key={msg.message_id}
                className={`flex gap-3 ${isClient ? 'justify-end' : 'justify-start'}`}
              >
                {!isClient && (
                  <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-indigo-600 to-purple-600 flex items-center justify-center text-white text-xs font-bold shrink-0 mt-1 shadow-sm">
                    MCA
                  </div>
                )}

                <div
                  className={`max-w-[78%] rounded-xl p-4 text-xs space-y-2 leading-relaxed ${
                    isClient
                      ? 'bg-blue-600 text-white rounded-tr-none shadow-sm'
                      : 'bg-mca-hover dark:bg-slate-800 text-slate-100 rounded-tl-none border border-white/10'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3 border-b border-black/10 dark:border-white/10 pb-1.5">
                    <span className="font-bold">
                      {msg.sender_name} ({msg.sender_role})
                    </span>
                    <div className="flex items-center gap-2">
                      {getCategoryBadge(msg.category)}
                      <span className="text-[10px] opacity-80 font-mono">
                        {new Date(msg.created_at).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>
                  </div>

                  {msg.subject && msg.subject !== 'Message from Client' && (
                    <div className="font-semibold text-xs opacity-90">
                      Subject: {msg.subject}
                    </div>
                  )}

                  <p className="whitespace-pre-wrap">{msg.content}</p>

                  {isClient && (
                    <div className="flex items-center justify-end gap-1 text-[10px] text-blue-100/90 pt-1">
                      <CheckCheck className="w-3 h-3" />
                      <span>Sent</span>
                    </div>
                  )}
                </div>

                {isClient && (
                  <div className="w-8 h-8 rounded-full bg-slate-700 flex items-center justify-center text-slate-200 text-xs font-bold shrink-0 mt-1">
                    {currentUser.name.charAt(0)}
                  </div>
                )}
              </div>
            );
          })}

          {filteredMessages.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full text-center text-slate-400">
              <MessageSquare className="w-10 h-10 mb-2 opacity-50" />
              <p className="text-sm font-semibold text-slate-200">No messages yet</p>
              <p className="text-xs text-slate-400 mt-1 max-w-xs">
                Send a message below to start a direct conversation with your Marketing Charm Agency account manager.
              </p>
            </div>
          )}
        </div>

        {/* Message Composer */}
        <div className="p-4 bg-mca-void/40 dark:bg-slate-850 border-t border-white/10 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              <span className="font-semibold">Category:</span>
              <select
                value={composerCategory}
                onChange={(e) => setComposerCategory(e.target.value as MessageCategory)}
                className="bg-mca-card dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs font-semibold rounded-lg px-2.5 py-1 text-slate-100 focus:outline-none"
              >
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <input
              type="text"
              value={messageSubject}
              onChange={(e) => setMessageSubject(e.target.value)}
              placeholder="Subject (optional)..."
              className="flex-1 bg-mca-card dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs rounded-lg px-3 py-1 text-white focus:outline-none"
            />
          </div>

          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={messageContent}
              onChange={(e) => setMessageContent(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  handleSend();
                }
              }}
              placeholder="Write your message to the agency account team... (Ctrl+Enter to send)"
              className="flex-1 bg-mca-card dark:bg-slate-800 border border-white/10 dark:border-slate-700 text-xs rounded-xl p-3 text-white focus:outline-none focus:border-indigo-500 leading-relaxed"
            />

            <button
              onClick={handleSend}
              disabled={!messageContent.trim() || isSending}
              className="px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors"
            >
              <span>Send</span>
              <Send className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
