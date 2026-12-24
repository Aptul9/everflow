'use client';

import { BookOpen, Check, CirclePause, Clock, ExternalLink, GitCommitVertical, LoaderCircle, Maximize2, MessageSquarePlus, MessagesSquare, Paperclip, Play, RotateCcw, RotateCw, Route, X } from 'lucide-react';
import { Sparkles } from '../initiatives/client-chat.tsx';
import { useEffect, useId, useRef, useState } from 'react';
import type { SourceMessage, TicketCard as CardData, TicketDetail } from '../../lib/web-types.ts';
import { cn } from '../../lib/utils.ts';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Checkbox } from '../ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '../ui/dialog.tsx';
import { ScrollArea } from '../ui/scroll-area.tsx';
import { ActionDialog } from './action-dialog.tsx';
import { Inline, Markdown } from './markdown.tsx';

export type Tone = 'needs' | 'working' | 'waiting' | 'failed' | 'done' | 'skipped';

export const tones: Record<Tone, { dot: string; badge: string; bar: string }> = {
  needs: { dot: 'bg-primary', badge: 'bg-accent text-accent-foreground', bar: 'bg-primary' },
  working: { dot: 'bg-info', badge: 'bg-info-soft text-info', bar: 'bg-info' },
  waiting: { dot: 'bg-warning', badge: 'bg-warning-soft text-warning', bar: 'bg-warning' },
  failed: { dot: 'bg-destructive', badge: 'bg-destructive-soft text-destructive', bar: 'bg-destructive' },
  done: { dot: 'bg-success', badge: 'bg-success-soft text-success', bar: 'bg-success' },
  skipped: { dot: 'bg-input', badge: 'bg-muted text-muted-foreground', bar: 'bg-input' },
};

function tone(ticket: CardData): Tone {
  if (ticket.lifecycle === 'dismissed') return 'skipped';
  if (ticket.lifecycle === 'done') return 'done';
  if (ticket.stage === 'Failed') return 'failed';
  if (ticket.lifecycle === 'proposed' || ticket.stage === 'Needs you') return 'needs';
  return ticket.stage === 'Waiting on them' ? 'waiting' : 'working';
}

export function formatTime(value: string | null): string {
  const date = new Date(value ?? '');
  if (!value || Number.isNaN(date.getTime())) return value ?? '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function Time({ value, className }: { value: string; className?: string }) {
  return <time dateTime={value} title={value} className={cn('tabular-nums', className)} suppressHydrationWarning>{formatTime(value)}</time>;
}

export function SafeLink({ url, children, className }: { url: string | null; children: React.ReactNode; className?: string }) {
  let safe: string | undefined;
  try {
    const value = new URL(url ?? '');
    if (['http:', 'https:'].includes(value.protocol) && !value.username && !value.password) safe = value.href;
  } catch { /* Invalid references remain literal text. */ }
  return safe ? <a href={safe} target="_blank" rel="noopener noreferrer" className={cn('text-primary underline-offset-2 hover:underline', className)}>{children}</a> : <span className={className}>{children}</span>;
}

export function Toggle({ expanded, controls, onClick, icon, children }: { expanded: boolean; controls: string; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return <Button variant="ghost" size="xs" type="button" aria-expanded={expanded} aria-controls={controls} onClick={onClick}
    className={cn('h-7 min-w-0 px-1.5 text-muted-foreground hover:text-foreground', expanded && 'bg-muted text-foreground')}>
    {icon}{children}
  </Button>;
}

// Why an attachment address failed: the relay's reason (light account, download queued...) or the status
async function reasonOf(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
  return typeof body?.error?.message === 'string' ? body.error.message : `Not available (${response.status})`;
}

async function failure(url: string): Promise<string> {
  try { return await reasonOf(await fetch(url, { cache: 'no-store' })); } catch { return 'Not available'; }
}

function Attachment({ item }: { item: SourceMessage['attachments'][number] }) {
  const [broken, setBroken] = useState('');
  const [loading, setLoading] = useState(false);
  const chip = 'inline-flex max-w-full min-w-0 items-center gap-1 rounded border bg-background px-1.5 py-0.5 text-[11px]';
  if (!item.url) return <span className={cn(chip, 'text-muted-foreground')} title={item.name}><Paperclip aria-hidden="true" className="size-3 shrink-0" /><span className="truncate">{item.name}</span></span>;
  if (item.kind === 'image' && !broken) {
    return <Dialog>
      <DialogTrigger asChild>
        <button type="button" aria-label={`Show ${item.name}`} title={item.name}
          className="block overflow-hidden rounded border bg-background focus-visible:outline-2 focus-visible:outline-ring">
          <img src={item.url} alt={item.name} loading="lazy" className="h-20 max-w-40 object-cover"
            onError={() => { void failure(item.url!).then(setBroken); }} />
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-3 overflow-auto sm:max-w-[min(1400px,calc(100vw-2rem))]">
        <DialogHeader className="pr-10 text-left"><DialogTitle className="text-sm">{item.name}</DialogTitle><DialogDescription className="sr-only">Message attachment</DialogDescription></DialogHeader>
        <img src={item.url} alt={item.name} className="mx-auto block h-auto max-w-full" />
        <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-xs text-primary underline-offset-2 hover:underline">Open in a new tab</a>
      </DialogContent>
    </Dialog>;
  }
  return <span className="inline-flex max-w-full min-w-0 flex-col gap-0.5">
    <a href={item.url} download={item.name} title={item.name} aria-busy={loading} className={cn(chip, 'text-primary hover:underline')}
      onClick={(event) => {
        // Fetched here, so a file the relay cannot give (download needs a browser, still queued) says why instead of a JSON page
        event.preventDefault();
        if (loading) return;
        setLoading(true); setBroken('');
        void fetch(item.url!, { cache: 'no-store' }).then(async (response) => {
          if (!response.ok) { setBroken(await reasonOf(response)); return; }
          const address = URL.createObjectURL(await response.blob());
          const link = Object.assign(document.createElement('a'), { href: address, download: item.name });
          link.click();
          setTimeout(() => URL.revokeObjectURL(address), 60_000);
        }).catch(() => setBroken('Not available')).finally(() => setLoading(false));
      }}>
      {loading ? <LoaderCircle aria-hidden="true" className="size-3 shrink-0 animate-spin" /> : <Paperclip aria-hidden="true" className="size-3 shrink-0" />}
      <span className="truncate">{item.name}</span>
    </a>
    {broken && <span role="status" className="text-[11px] text-destructive">{broken}</span>}
  </span>;
}

export function MessageList({ id, messages, label = 'Source messages' }: { id: string; messages: SourceMessage[]; label?: string }) {
  return <ScrollArea id={id} className="rounded-md border bg-muted/40 [&_[data-slot=scroll-area-viewport]]:max-h-72">
    <ol aria-label={label} className="divide-y">
      {messages.map((message) => <li key={message.id} className="space-y-0.5 px-2.5 py-2">
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground">{message.sender ?? 'Unknown sender'}</span>
          <span className="rounded bg-background px-1 font-mono text-[10px]">{message.source}</span>
          {message.conversation && <span className="min-w-0 truncate" title={message.conversation}>{message.conversation}</span>}
          <Time value={message.sent_at} />
        </p>
        <p className="text-[13px] whitespace-pre-wrap">{message.text ?? '(no text)'}</p>
        {message.attachments?.length > 0 && <ul aria-label="Attachments" className="flex flex-wrap items-end gap-1.5 pt-1">
          {message.attachments.map((item, index) => <li key={`${index}:${item.name}`} className="max-w-full min-w-0"><Attachment item={item} /></li>)}
        </ul>}
      </li>)}
    </ol>
    {messages.length === 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground">No source messages.</p>}
  </ScrollArea>;
}

function Timeline({ id, ticket, revision }: { id: string; ticket: number; revision: string }) {
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [error, setError] = useState('');
  const loaded = useRef('');
  useEffect(() => {
    const version = `${ticket}:${revision}`;
    if (loaded.current === version) return;
    const controller = new AbortController();
    setError('');
    void fetch(`/api/ticket/${ticket}`, { signal: controller.signal, cache: 'no-store' }).then(async (response) => {
      if (!response.ok) throw new Error(`Timeline unavailable (${response.status})`);
      const next = await response.json() as TicketDetail;
      if (!Array.isArray(next.timeline)) throw new Error('Invalid timeline response');
      if (!controller.signal.aborted) { loaded.current = version; setDetail(next); }
    }).catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Timeline unavailable'); });
    return () => controller.abort();
  }, [revision, ticket]);
  return <div id={id} className="rounded-md border bg-muted/40 px-2.5 py-2">
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {!detail && !error && <p role="status" className="text-xs text-muted-foreground">Loading timeline...</p>}
    {detail && <ol aria-label="Timeline events" className="space-y-2.5 border-l pl-3">
      {detail.timeline.map((event) => <li key={event.id} className="relative">
        <span aria-hidden="true" className="absolute top-1.5 -left-[17px] size-2 rounded-full border-2 border-card bg-input" />
        <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground"><Time value={event.at} /><span>{event.actor}</span><span className="rounded bg-background px-1 font-mono text-[10px]">{event.kind}</span></p>
        <p className="text-[13px] whitespace-pre-wrap"><SafeLink url={event.link}>{event.body}</SafeLink></p>
      </li>)}
      {detail.timeline.length === 0 && <li className="text-xs text-muted-foreground">No timeline events.</li>}
    </ol>}
  </div>;
}

export function age(now: number, at: string): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  return minutes < 60 ? `${minutes}m` : minutes < 1_440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1_440)}d`;
}

export function Field({ label, expanded, children }: { label: string; expanded: boolean; children: React.ReactNode }) {
  return <div className="min-w-0 rounded-md border border-foreground/15 bg-muted px-2.5 py-1.5">
    <dt className="text-[10px] font-semibold tracking-wide text-foreground/75 uppercase">{label}</dt>
    <dd className={cn('text-[13px] whitespace-pre-wrap', !expanded && 'line-clamp-4')}>{children}</dd>
  </div>;
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="space-y-1.5">
    <h3 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
    {children}
  </section>;
}

// Full text of a card in a popup; the card itself stays a clamped preview
export function Expand({ label, title, meta, children }: { label: string; title: string; meta: React.ReactNode; children: React.ReactNode }) {
  return <Dialog>
    <DialogTrigger asChild>
      <Button variant="ghost" size="xs" type="button" data-shortcut="e" aria-label={label} title={`${label} (e)`} className="h-7 px-1.5 text-muted-foreground hover:text-foreground">
        <Maximize2 aria-hidden="true" />Expand
      </Button>
    </DialogTrigger>
    <DialogContent className="max-h-[calc(100dvh-2rem)] gap-4 overflow-y-auto sm:max-w-3xl">
      <DialogHeader className="gap-1.5 pr-10 text-left">
        <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">{meta}</DialogDescription>
        <DialogTitle className="text-lg leading-snug">{title}</DialogTitle>
      </DialogHeader>
      {children}
    </DialogContent>
  </Dialog>;
}

function Notes({ ticket }: { ticket: CardData }) {
  if (ticket.refs.length === 0 && ticket.kb_notes.length === 0) return null;
  return <div className="flex flex-wrap gap-1 text-[11px]">
    {ticket.refs.length > 0 && <ul aria-label="References" className="flex flex-wrap gap-1">{ticket.refs.map((ref) => <li key={ref.id}>
      <SafeLink url={ref.url} className="inline-flex items-center rounded border border-primary/20 bg-accent px-1.5 py-px font-medium text-accent-foreground">{ref.key}</SafeLink>
    </li>)}</ul>}
    {ticket.kb_notes.length > 0 && <ul aria-label="KB paths" className="flex min-w-0 flex-wrap gap-1">{ticket.kb_notes.map((path, index) => <li key={`${index}:${path}`} title={path}
      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded border bg-muted px-1.5 py-px text-muted-foreground">
      <BookOpen aria-hidden="true" className="size-3 shrink-0" /><code className="font-mono break-all">{path}</code>
    </li>)}</ul>}
  </div>;
}

// The note sections (S) and log entries (L) an AI ticket's why rests on, as small chips with the text on hover
function WhySources({ why }: { why: NonNullable<CardData['why']> }) {
  return <ul aria-label="Sources" className="mt-1 flex flex-wrap gap-1 whitespace-normal">
    {why.sources.map((source) => <li key={source.id} title={source.text}
      className="inline-flex max-w-full min-w-0 items-center rounded border bg-background px-1.5 py-px text-[10px] font-medium text-muted-foreground">
      <span className="truncate">{source.id} · {source.kind === 'log' && source.date ? `${source.date.slice(8, 10)}/${source.date.slice(5, 7)}` : source.text}</span>
    </li>)}
  </ul>;
}

function TicketDetails({ ticket, now, badge }: { ticket: CardData; now: number; badge: string }) {
  const messagesId = useId();
  const relatedId = useId();
  const timelineId = useId();
  return <Expand label={`Expand ticket #${ticket.id}`} title={ticket.title} meta={<>
    <Badge className={cn('border-transparent px-1.5 text-[11px]', badge)}>{ticket.lifecycle === 'proposed' ? 'Proposed' : ticket.stage}</Badge>
    {ticket.confidence !== null && <span><span className="font-medium text-foreground tabular-nums">{Math.round(ticket.confidence * 100)}%</span> conf.</span>}
    {ticket.maybe_ticket !== null && <span className="rounded border border-dashed px-1">Maybe #{ticket.maybe_ticket}</span>}
    <span className="font-semibold text-foreground">{ticket.client ?? 'Unassigned'}</span>
    <span>Age: {age(now, ticket.created_at)}</span>
    <span className="font-mono">#{ticket.id}</span>
  </>}>
    {ticket.summary && <Markdown text={ticket.summary} className="text-sm" />}
    <dl className="grid gap-2">
      {ticket.lifecycle === 'proposed' && <>
        <Field label="Ask" expanded><Markdown text={ticket.ask || '(none)'} /></Field>
        <Field label="Proposal" expanded><Markdown text={ticket.proposal || '(none)'} /></Field>
      </>}
      {ticket.report_line && <Field label="Report" expanded><Markdown text={ticket.report_line} /></Field>}
      {ticket.why ? <Field label="Why" expanded><Markdown text={ticket.why.text} /><WhySources why={ticket.why} /></Field>
        : ticket.reason && <Field label="Why" expanded><Markdown text={ticket.reason} /></Field>}
      {ticket.session_title && <Field label="Session" expanded>{ticket.session_title}</Field>}
    </dl>
    <Notes ticket={ticket} />
    <Section title={`Messages (${ticket.messages.length})`}><MessageList id={messagesId} messages={ticket.messages} /></Section>
    {ticket.related.length > 0 && <Section title={`Related from other chats (${ticket.related.length})`}>
      <MessageList id={relatedId} messages={ticket.related} label="Related messages" />
    </Section>}
    <Section title="Timeline"><Timeline id={timelineId} ticket={ticket.id} revision={ticket.timeline_revision} /></Section>
  </Expand>;
}

const leadLabels = { job: ['lead', 'Opened and fed by the client\'s lead'], you: ['you', 'Only you can do this one: no agent works on it'],
  unrouted: ['not routed', 'The lead did not place these messages in time'] } as const;

// Hands the messages of a card or a skipped batch to the client's lead, with a note
export function GiveToLead(props: { what: string; wide?: boolean; disabled: boolean; onGive: (note: string) => Promise<unknown> }) {
  return <ActionDialog label={`Give ${props.what} to the lead`} display={props.wide === false ? 'To lead' : 'Give to lead'} title={`Give ${props.what} to the lead`} confirm="Give to lead" safe size="sm"
    description="The lead puts the messages on the job they belong to, or opens one. This card closes." field="Note for the lead (optional)" placeholder="What this is about, or the job it belongs to"
    icon={<Route aria-hidden="true" />} className={cn('h-9 min-w-0 sm:h-8', props.wide && 'col-span-2')} disabled={props.disabled} onConfirm={(note) => props.onGive(note.trim())} />;
}

const chatLink = 'inline-flex shrink-0 items-center gap-1 rounded px-1 font-semibold underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring';

export function TicketCard(props: {
  ticket: CardData;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  enabled: boolean;
  chats: boolean;
  chatProject?: string;
  // [web] chat_origin: Open shows the chat in a dialog on the board (onOpenChat) instead of the app
  chatOrigin?: string;
  onOpenChat?: () => void;
  // Discuss saved: the board opens the chat once the daemon has created it
  onDiscussed?: () => void;
  expired: boolean;
  pending: ReadonlySet<string>;
  errors: Record<string, string>;
  post: (key: string, path: string, input?: Record<string, string | number | null>) => Promise<unknown>;
  now: number;
  onDrag?: (dragging: boolean) => void;
}) {
  const { ticket, post } = props;
  const heading = useId();
  const messagesId = useId();
  const timelineId = useId();
  const [messagesOpen, setMessagesOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const keys = { start: `ticket:${ticket.id}:start`, discuss: `ticket:${ticket.id}:discuss`, dismiss: `ticket:${ticket.id}:dismiss`, close: `ticket:${ticket.id}:close`, clear: `ticket:${ticket.id}:clear`,
    startNow: `ticket:${ticket.id}:start-now`, restore: `ticket:${ticket.id}:restore`, later: `ticket:${ticket.id}:later`, lead: `ticket:${ticket.id}:lead` };
  const terminal = ticket.lifecycle === 'done' || ticket.lifecycle === 'dismissed';
  const error = props.errors[keys.start] || props.errors[keys.discuss] || props.errors[keys.dismiss] || props.errors[keys.close] || props.errors[keys.clear] || props.errors[keys.startNow]
    || props.errors[keys.restore] || props.errors[keys.later] || props.errors[keys.lead];
  const job = ticket.lead === 'job' && ticket.lifecycle === 'active', personal = ticket.lead === 'you';
  const style = tones[tone(ticket)];
  const actions = props.enabled && !terminal;
  const starting = props.pending.has(keys.start);
  // A wait has no chat until Antonio discusses it (or a message opens one): in Them, or in Needs you once answered
  const unopened = ticket.lifecycle === 'active' && !ticket.session_id && (ticket.stage === 'Waiting on them' || ticket.stage === 'Needs you');
  const discuss = (wide: boolean) => <ActionDialog label="Discuss" title={`Discuss ticket #${ticket.id} in OpenChamber`} confirm="Open chat" discuss shortcut="c" size="sm"
    icon={<MessageSquarePlus aria-hidden="true" />} className={cn('h-9 min-w-0 sm:h-8', wide && 'col-span-2')} disabled={props.expired || props.pending.has(keys.discuss)}
    onConfirm={(note) => post(keys.discuss, `/api/ticket/${ticket.id}/discuss`, note.trim() ? { note } : {}).then((result) => { props.onDiscussed?.(); return result; })} />;
  return <article tabIndex={-1} aria-labelledby={heading} data-ticket-id={ticket.id} draggable={actions}
    onDragStart={(event) => { event.dataTransfer?.setData('text/plain', `#${ticket.id}`); props.onDrag?.(true); }} onDragEnd={() => props.onDrag?.(false)}
    className={cn('group/card relative scroll-mt-28 overflow-hidden rounded-lg border bg-card transition-colors hover:border-foreground/20', actions && 'cursor-grab active:cursor-grabbing',
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', props.selected && 'border-primary/40 bg-accent/40')}>
    <span data-stripe aria-hidden="true" className={cn('absolute inset-y-0 left-0 w-1', style.bar)} />
    <div className="space-y-2 p-3">
      <div className="flex min-w-0 items-center gap-2 text-xs">
        {props.enabled && <Checkbox checked={props.selected} onCheckedChange={(checked) => props.onSelect(checked === true)} aria-label={`Select ticket #${ticket.id}`} className="size-4.5" />}
        <span className="min-w-0 truncate font-semibold" title={ticket.client ?? undefined}>{ticket.client ?? 'Unassigned'}</span>
        <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-muted-foreground"><Clock aria-hidden="true" className="size-3" /><time dateTime={ticket.created_at} title={ticket.created_at} className="tabular-nums">Age: {age(props.now, ticket.created_at)}</time></span>
        {props.enabled && terminal && <Button type="button" variant="ghost" size="icon-sm" aria-label={`Clear ticket #${ticket.id}`} title="Clear from the board (the ticket is kept)"
          className="-my-1 -mr-1.5 size-7 shrink-0 text-muted-foreground hover:text-foreground" disabled={props.expired || props.pending.has(keys.clear)}
          onClick={() => { void post(keys.clear, `/api/ticket/${ticket.id}/clear`).catch(() => {}); }}><X aria-hidden="true" /></Button>}
      </div>
      <h4 id={heading} className="text-sm leading-snug font-semibold"><span className="sr-only">{`Ticket #${ticket.id}:`}</span>{' '}{ticket.title}</h4>
      {/* A closed ticket keeps its chat, archived in OpenChamber */}
      {ticket.session_id && <p title={`Session ${ticket.session_id}`} className="flex min-w-0 items-center gap-1.5 rounded-md bg-info-soft px-2 py-1 text-xs font-medium text-info">
        {ticket.chat_running && ticket.asking === null ? <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin" /> : <MessagesSquare aria-hidden="true" className="size-3.5 shrink-0" />}
        <span className="min-w-0">{`${ticket.asking !== null ? 'Chat waits on your answer' : ticket.chat_running ? 'Chat working now' : terminal ? 'Chat in OpenChamber' : 'Chat open in OpenChamber'}${props.chatProject ? `, project ${props.chatProject}` : ''}`}</span>
        {props.chatOrigin && props.onOpenChat ? <button type="button" onClick={props.onOpenChat} aria-label={`Open the chat of ticket #${ticket.id}`} className={cn('ml-auto', chatLink)}>
          Open<Maximize2 aria-hidden="true" className="size-3" />
        </button> : <a href={`openchamber://session/${encodeURIComponent(ticket.session_id)}`} aria-label={`Open the chat of ticket #${ticket.id} in OpenChamber`}
          className={cn('ml-auto', chatLink)}>
          Open<ExternalLink aria-hidden="true" className="size-3" />
        </a>}
      </p>}
      {/* Approved input queued for more than a minute: other chats hold every slot, or old work holds new input after a restart */}
      {actions && props.chats && ticket.chat_waiting_since && props.now - Date.parse(ticket.chat_waiting_since) > 60_000 && <p
        className="flex min-w-0 items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-xs font-medium text-warning">
        <Clock aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0">{`${ticket.session_id ? 'New input not sent' : 'Chat not started'}, queued ${age(props.now, ticket.chat_waiting_since)}`}</span>
        <button type="button" aria-label={`Start the chat of ticket #${ticket.id} now`} title="Skip the queue for this ticket" className={cn('ml-auto', chatLink)}
          disabled={props.expired || props.pending.has(keys.startNow)} onClick={() => { void post(keys.startNow, `/api/ticket/${ticket.id}/start-now`).catch(() => {}); }}>
          Start now<Play aria-hidden="true" className="size-3" />
        </button>
      </p>}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <Badge className={cn('border-transparent px-1.5 text-[11px]', style.badge)}>{ticket.lifecycle === 'proposed' ? 'Proposed' : ticket.stage}</Badge>
        {ticket.lifecycle === 'proposed' && ticket.stage === 'Failed' && <Badge variant="destructive" className="px-1.5 text-[11px]">Failed</Badge>}
        {ticket.machine && <Badge variant="outline" title={`Its chat runs on ${ticket.machine}`} className="px-1.5 text-[11px]">{ticket.machine}</Badge>}
        {ticket.lead && <Badge variant="outline" title={leadLabels[ticket.lead][1]} className="px-1.5 text-[11px]">{leadLabels[ticket.lead][0]}</Badge>}
        {ticket.confidence !== null && <span className="text-muted-foreground"><span className="font-medium text-foreground tabular-nums">{Math.round(ticket.confidence * 100)}%</span> conf.</span>}
        {ticket.maybe_ticket !== null && <span className="rounded border border-dashed px-1 text-muted-foreground">Maybe #{ticket.maybe_ticket}</span>}
        {ticket.lifecycle === 'dismissed' && ticket.dismissed_by === 'overview_chat' && <Badge variant="outline" title="Dismissed by the client's Overview chat after your yes"
          className="gap-1 px-1.5 text-[11px]"><Sparkles className="size-3" />dalla chat</Badge>}
        {ticket.dismissed_by === 'overview_refresh' && (ticket.lifecycle === 'done' || ticket.lifecycle === 'dismissed') && <Badge variant="outline"
          title={`Closed by the Overview refresh: ${ticket.report_line ?? ''}`} className="gap-1 px-1.5 text-[11px]"><Sparkles className="size-3" />refresh</Badge>}
        {ticket.fresh && <Badge variant="outline" title={ticket.fresh === 'new' ? 'Added by the latest Overview refresh' : 'Changed by the latest Overview refresh'}
          className="border-primary/40 px-1.5 text-[11px] text-primary">{ticket.fresh}</Badge>}
        <span className="ml-auto font-mono text-muted-foreground">#{ticket.id}</span>
      </div>
      {/* The card is a glance: the AI sum-up, the chat's open question, or its latest status while it runs; the rest is in Expand */}
      {(ticket.asking || ticket.lifecycle === 'active' && ticket.report_line || ticket.summary) && <p className="line-clamp-2 text-[13px] whitespace-pre-wrap">
        <Inline text={ticket.asking || ticket.lifecycle === 'active' && ticket.report_line || ticket.summary} />
      </p>}
      {/* only the text is clamped, so the source chips always show */}
      {ticket.why && ticket.lifecycle === 'proposed' && <dl><Field label="Perché" expanded><span className="line-clamp-3"><Inline text={ticket.why.text} /></span><WhySources why={ticket.why} /></Field></dl>}
      <TicketDetails ticket={ticket} now={props.now} badge={style.badge} />
      {error && <p role="alert" className="rounded-md bg-destructive-soft px-2.5 py-1.5 text-xs text-destructive">{error}</p>}
    </div>
    {/* Two equal columns: Start and Discuss over Done and Dismiss, so every label fits and nothing wraps alone; a wait's Discuss takes the row */}
    {actions && <div className="grid grid-cols-2 gap-1.5 border-t px-3 py-2">
      {ticket.lifecycle === 'proposed' && !personal && props.chats && <>
        <Button type="button" size="sm" data-shortcut="s" data-action="start" title="Start (s)" aria-label={starting ? 'Saving Start' : 'Start'} className="h-9 min-w-0 sm:h-8" disabled={props.expired || starting}
          onClick={() => { void post(keys.start, `/api/ticket/${ticket.id}/start`).catch(() => {}); }}>
          {starting ? <RotateCw aria-hidden="true" className="animate-spin" /> : <Play aria-hidden="true" />}<span className="truncate">{starting ? 'Saving Start' : 'Start'}</span>
        </Button>
        {discuss(false)}
      </>}
      {unopened && props.chats && discuss(true)}
      <ActionDialog label="Mark done" display="Done" title={`Mark ticket #${ticket.id} done`} confirm="Confirm done" safe action="done"
        placeholder="What was done by hand (optional)" size="sm" icon={<Check aria-hidden="true" />}
        className="h-9 min-w-0 sm:h-8" disabled={props.expired || props.pending.has(keys.close)}
        onConfirm={(reason) => post(keys.close, `/api/ticket/${ticket.id}/close`, { reason })} />
      <ActionDialog label={job ? 'Stop' : 'Dismiss'} display={job ? 'Stop' : 'Dismiss'} title={job ? `Stop job #${ticket.id}` : `Dismiss ticket #${ticket.id}`} confirm={job ? 'Stop the job' : 'Confirm dismiss'} shortcut="d" action="dismiss" mute="optional"
        size="sm" icon={<X aria-hidden="true" />} className="h-9 min-w-0 sm:h-8" disabled={props.expired || props.pending.has(keys.dismiss)}
        onConfirm={(reason, mute) => post(keys.dismiss, `/api/ticket/${ticket.id}/dismiss`, mute === undefined ? { reason } : { reason, mute_minutes: mute })} />
      {(job || personal) && <Button type="button" variant="outline" size="sm" className={cn('h-9 min-w-0 sm:h-8', job && 'col-span-2')} title="Put aside: no work on it until you resume it or something urgent arrives"
        disabled={props.expired || props.pending.has(keys.later)} onClick={() => { void post(keys.later, `/api/ticket/${ticket.id}/later`).catch(() => {}); }}><CirclePause aria-hidden="true" />Later</Button>}
      {ticket.lead && ticket.lead !== 'job' && !ticket.lead_shared && ticket.lifecycle === 'proposed' && <GiveToLead what={`ticket #${ticket.id}`} wide={!personal} disabled={props.expired || props.pending.has(keys.lead)}
        onGive={(note) => post(keys.lead, `/api/ticket/${ticket.id}/lead`, note ? { note } : {})} />}
    </div>}
    {/* A proposal the Overview chat dismissed, never started: back to its column; a ticket the Overview refresh closed: back as it was */}
    {props.enabled && ticket.restorable && <div className="border-t px-3 py-2">
      <Button type="button" variant="outline" size="sm" className="h-9 w-full sm:h-8" aria-label={`Ripristina ticket #${ticket.id}`}
        title={ticket.dismissed_by === 'overview_refresh' ? 'Back to the state it had before the refresh closed it' : 'Back among the proposals'}
        disabled={props.expired || props.pending.has(keys.restore)} onClick={() => { void post(keys.restore, `/api/ticket/${ticket.id}/restore`).catch(() => {}); }}>
        <RotateCcw aria-hidden="true" />Ripristina</Button>
    </div>}
    <div className="flex flex-wrap items-center gap-1 border-t px-2 py-1">
      <Toggle expanded={messagesOpen} controls={messagesId} onClick={() => setMessagesOpen(!messagesOpen)} icon={<MessagesSquare aria-hidden="true" />}>Messages ({ticket.messages.length})</Toggle>
      <Toggle expanded={timelineOpen} controls={timelineId} onClick={() => setTimelineOpen(!timelineOpen)} icon={<GitCommitVertical aria-hidden="true" />}>Timeline</Toggle>
    </div>
    {(messagesOpen || timelineOpen) && <div className="space-y-2 px-2 pb-2">
      {messagesOpen && <MessageList id={messagesId} messages={ticket.messages} />}
      {messagesOpen && ticket.related.length > 0 && <>
        <p className="px-0.5 text-[11px] font-medium text-muted-foreground">Related from other chats ({ticket.related.length})</p>
        <MessageList id={`${messagesId}-related`} messages={ticket.related} label="Related messages" />
      </>}
      {timelineOpen && <Timeline id={timelineId} ticket={ticket.id} revision={ticket.timeline_revision} />}
    </div>}
  </article>;
}
