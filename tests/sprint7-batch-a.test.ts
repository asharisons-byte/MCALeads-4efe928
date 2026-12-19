/**
 * Sprint 7 Batch A (MCA-055 design system + WCAG 2.2 AA,
 * MCA-056 mobile inbox + dialer).
 *
 * No browser/axe harness exists in this repo and no new dependency
 * was added, so these are honest static checks: contrast ratios are
 * recomputed from the design tokens, the CSS guarantees (visible
 * focus, reduced motion, skip link, 44px targets) are asserted in
 * source, the honest queue-status labelling is unit-tested, and the
 * main surfaces are checked for the landmarks / labels / dialog
 * semantics the audit added. This is NOT a claim of full axe-clean
 * or screen-reader verification — see SPRINT-7-NOTES.md residuals.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONTRAST_PAIRS, contrastRatio, colorTokens, layoutTokens } from '../src/design/tokens.js';
import { describeQueueStatus } from '../src/lib/queueStatus.js';

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');

function allTsx(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(join(root, path)).isDirectory()
      ? allTsx(path)
      : path.endsWith('.tsx')
        ? [path]
        : [];
  });
}

test('MCA-055: every design-token text pair meets WCAG AA contrast', () => {
  assert.ok(CONTRAST_PAIRS.length >= 50, 'contrast matrix covers text x surfaces');
  for (const pair of CONTRAST_PAIRS) {
    const ratio = contrastRatio(pair.foreground, pair.background);
    assert.ok(
      ratio >= pair.minimum,
      `${pair.usage} ${pair.foreground} on ${pair.background} is ${ratio.toFixed(2)}:1, needs ${pair.minimum}:1`
    );
  }
  // The old dim slate values really did fail — guard against reverting.
  assert.ok(contrastRatio('#64748b', colorTokens.surfaceHover) < 4.5);
  assert.ok(contrastRatio('#475569', colorTokens.surfaceHover) < 4.5);
  assert.equal(layoutTokens.touchTargetPx, 44);
});

test('MCA-055: CSS carries AA re-base, visible focus, reduced motion, skip link', () => {
  const css = read('src/index.css');
  assert.match(css, new RegExp(`--color-slate-500:\\s*${colorTokens.textDim}`));
  assert.match(css, new RegExp(`--color-slate-600:\\s*${colorTokens.textDimmer}`));
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.mca-skip-link:focus-visible/);
  assert.match(css, /\.mca-touch\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /input::placeholder,[\s\S]*?color:\s*#94a3b8/);
  assert.match(css, /@media \(forced-colors: active\)/);
});

test('MCA-056: queued/unknown work is never labelled as sent', () => {
  for (const status of [
    'QUEUED',
    'PENDING',
    'SCHEDULED',
    'RETRYING',
    'PROCESSING',
    'RUNNING',
    'UNKNOWN',
    'TIMEOUT',
    'FAILED',
    'CANCELLED',
    '',
    null,
    undefined,
    'SOMETHING_NEW',
  ]) {
    const described = describeQueueStatus(status as any);
    assert.equal(described.claimsSent, false, `${status} must not claim sent`);
    assert.notEqual(described.label, 'Sent');
    assert.notEqual(described.label, 'Delivered');
  }
  assert.match(describeQueueStatus('QUEUED').label, /not sent yet/i);
  assert.match(describeQueueStatus('UNKNOWN').label, /verify before resending/i);
  assert.equal(describeQueueStatus('SENT').claimsSent, true);
  assert.equal(describeQueueStatus('DELIVERED').claimsSent, true);
  assert.equal(describeQueueStatus('delivered').label, 'Delivered');
});

test('MCA-055/056: app shell has skip link, main landmark, mobile bottom nav', () => {
  const app = read('src/App.tsx');
  assert.match(app, /<SkipLink \/>/);
  assert.match(app, /id="main-content" tabIndex=\{-1\}/);
  assert.match(app, /<MobileBottomNav/);
  assert.match(app, /role="status" aria-live="polite"/, 'sync notice is a live region');

  const nav = read('src/components/MobileBottomNav.tsx');
  assert.match(nav, /aria-label="Primary \(mobile\)"/);
  assert.match(nav, /md:hidden/);
  assert.match(nav, /min-h-\[56px\]/, 'bottom-nav targets exceed 44px');
  assert.match(nav, /aria-current=\{active \? 'page' : undefined\}/);
  assert.match(nav, /mca-safe-bottom/);

  const sidebar = read('src/components/Sidebar.tsx');
  assert.match(sidebar, /max-md:-translate-x-full/, 'sidebar is a drawer on mobile');
  assert.match(sidebar, /aria-label="Workspace"/);
  assert.match(sidebar, /aria-current=\{active \? 'page' : undefined\}/);
  assert.match(sidebar, /min-h-\[44px\] md:min-h-0/, 'nav items are 44px on mobile');

  const header = read('src/components/Header.tsx');
  assert.match(header, /htmlFor="global-search-input"/);
  assert.match(header, /aria-expanded=\{isStageOpen\}/);
  assert.match(header, /event\.key|e\.key/, 'Escape handling present');
});

test('MCA-056: inbox is honest, labelled and thumb-reachable', () => {
  const conversation = read('src/components/SMSConversationView.tsx');
  assert.match(conversation, /QueueStatusChip status=\{msg\.status\}/);
  assert.doesNotMatch(
    conversation,
    /<span>Sent<\/span>/,
    'the old else-branch that rendered queued/unknown as Sent is gone'
  );
  assert.match(conversation, /role="log" aria-label="Messages"/);
  assert.match(conversation, /sticky bottom-0/, 'composer sticks on mobile');
  assert.match(conversation, /aria-label=\{isSending \? 'Sending message' : 'Send message'\}/);

  const inbox = read('src/components/SMSOutreachView.tsx');
  assert.match(inbox, /Open thread/, 'keyboard/touch path into a thread, not click-only rows');
  assert.match(inbox, /aria-pressed=\{filterTab === tab\}/);
  assert.match(inbox, /QueueStatusChip status=\{msg\.status\}/);
  assert.ok(
    (inbox.match(/min-h-\[44px\]/g) || []).length >= 5,
    'inbox actions meet the 44px target'
  );
});

test('MCA-056: dialer is a trapped dialog, full-screen on mobile, labelled keypad', () => {
  const dialer = read('src/components/DialerModal.tsx');
  assert.match(dialer, /role="dialog" aria-modal="true" aria-labelledby="mca-dialer-title"/);
  assert.match(dialer, /useModalA11y<HTMLDivElement>/);
  assert.match(dialer, /h-\[100dvh\]/, 'full-screen sheet on phones');
  assert.match(dialer, /aria-label=\{`Dial /);
  assert.match(dialer, /className="h-14 min-w-\[44px\]/, 'keypad keys are 56px');
  assert.match(dialer, /aria-pressed=\{isMuted\}/);
  assert.match(dialer, /role="status" aria-live="polite"/, 'call state is announced');
});

test('MCA-055: tabs, dialogs and live states on audited surfaces', () => {
  const leadManagement = read('src/components/LeadManagementView.tsx');
  assert.match(leadManagement, /role="tablist" aria-label="Lead management sections"/);
  assert.match(leadManagement, /role="tab"\s+aria-selected=\{tab === id\}/);
  assert.match(leadManagement, /role="alert"/);
  assert.match(leadManagement, /role="status" aria-live="polite"/);

  const approvals = read('src/components/ai-workforce/ApprovalCenterView.tsx');
  assert.match(approvals, /role="tablist" aria-label="Approvals"/);
  assert.equal((approvals.match(/role="dialog" aria-modal="true"/g) || []).length, 3);
  assert.match(approvals, /min-h-\[44px\] flex-1 justify-center sm:flex-none/);

  for (const path of [
    'src/components/HelpSupportView.tsx',
    'src/components/PortalAdminPanel.tsx',
    'src/components/MigrationAdminView.tsx',
  ]) {
    const source = read(path);
    assert.match(source, /role="alert"/, `${path} announces errors`);
    assert.match(source, /role="status"/, `${path} announces notices`);
    assert.match(source, /<h1/, `${path} has a page heading`);
  }

  const a11y = read('src/components/a11y.tsx');
  for (const pattern of [/SkipLink/, /LiveRegion/, /EmptyState/, /ErrorState/, /useModalA11y/, /QueueStatusChip/]) {
    assert.match(a11y, pattern);
  }
  assert.match(a11y, /event\.key === 'Escape'/);
  assert.match(a11y, /previouslyFocused\.current\?\.focus/, 'focus is restored on close');
});

test('MCA-055: icon-only controls and inputs carry accessible names at scale', () => {
  const files = allTsx('src');
  const combined = files.map((file) => read(file)).join('\n');
  const labels = (combined.match(/aria-label/g) || []).length;
  assert.ok(labels >= 400, `expected >=400 aria-labels after the audit, found ${labels}`);
  // Every audited main surface carries at least one accessible name.
  for (const path of [
    'src/components/Sidebar.tsx',
    'src/components/Header.tsx',
    'src/components/Dashboard.tsx',
    'src/components/LeadsTable.tsx',
    'src/components/LeadManagementView.tsx',
    'src/components/SMSOutreachView.tsx',
    'src/components/DialerModal.tsx',
    'src/components/MigrationAdminView.tsx',
    'src/components/HelpSupportView.tsx',
    'src/components/PortalAdminPanel.tsx',
    'src/App.tsx',
  ]) {
    assert.match(read(path), /aria-label|aria-labelledby|htmlFor/, path);
  }
  // Images keep alt text (audit found 4 imgs, all with alt).
  for (const file of files) {
    const source = read(file);
    for (const img of source.match(/<img\b[^>]*>/g) || []) {
      assert.match(img, /\balt=/, `${file}: img without alt`);
    }
  }
});

test('MCA-056: PWA manifest + real icons, and no fake offline claim', () => {
  const manifest = JSON.parse(read('public/manifest.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#0c0e15');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);
  for (const icon of manifest.icons) {
    const path = join('public', icon.src.replace(/^\//, ''));
    assert.ok(existsSync(join(root, path)), `${icon.src} exists`);
    const bytes = readFileSync(join(root, path));
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${icon.src} is a real PNG`);
    const [width, height] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    assert.equal(`${width}x${height}`, icon.sizes, `${icon.src} dimensions match manifest`);
  }
  const html = read('index.html');
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /name="theme-color"/);
  assert.match(html, /viewport-fit=cover/);
  // Manifest-only by design: no service worker is registered, so the
  // authenticated shell can never be served stale after sign-out.
  const combined = allTsx('src').map((file) => read(file)).join('\n') + html;
  assert.doesNotMatch(combined, /serviceWorker\.register/);
  assert.match(manifest.description, /network connection/i);
});
