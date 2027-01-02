import { type FormEvent, useRef, useState } from 'react';
import { describeFailure, request } from '../http.ts';
import { nameAmong } from '../names.ts';
import { t } from '../strings.ts';
import { Button, Form, formatTime, Message, useFocusHeld } from '../ui.tsx';

export interface Channel {
  id: number;
  name: string;
  type: string;
  enabled: boolean;
  removedAt: string | null;
  hasSecret: boolean;
  /** What failed for good since it last accepted a message (apps/server notify/channels.ts). */
  refused: { since: string; messages: number } | null;
  /** Only in the answer to a change that moved the channel and so cleared its stored credential. */
  secretCleared?: true;
  config: {
    url?: string;
    secretHeader?: string;
    serverUrl?: string;
    topic?: string;
    priority?: number;
  };
}
/** Scheme, host and port of an address, by which the server decides whether a credential stays. */
function originOf(address: string | undefined): string | null {
  try {
    return address === undefined ? null : new URL(address).origin;
  } catch {
    return null;
  }
}

/**
 * What a channel's buttons say they act on: its name, and where another has it too its kind, then its
 * host. No more of the address is said: a topic, or the path of a webhook, can be its only secret.
 */
export function channelName(channel: Channel, all: readonly Channel[]): string {
  return nameAmong(channel, all, ({ name, type, config }) => {
    const address = config.serverUrl ?? config.url ?? '';
    return [name, type, ...(URL.canParse(address) ? [new URL(address).host] : [])];
  });
}

interface Props {
  channel?: Channel;
  /** What its buttons act on, for their accessible names; none for the form that adds one. */
  name?: string;
  changed: (channel: Channel) => void;
}
export function ChannelForm({ channel, name, changed }: Props) {
  // While it saves the fields are read-only: what is typed then would go with the form.
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(channel?.type ?? 'webhook');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clear, setClear] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [secretTyped, setSecretTyped] = useState(false);
  // The button that opens the form goes with that, and the form goes with its Save or its Cancel.
  const form = useRef<HTMLFormElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const holdAtForm = useFocusHeld(form);
  const holdAtOpener = useFocusHeld(opener);
  const title = channel ? t.editChannel : t.addChannel;
  const about = name ?? t.newChannel;
  const config = channel?.config;
  const from = originOf(config?.serverUrl ?? config?.url);
  const to = address === null ? from : originOf(address);
  const leaves =
    channel?.hasSecret === true && !clear && !secretTyped && to !== null && to !== from;
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = new FormData(e.currentTarget);
    const val = (name: string) => String(fields.get(name) ?? '');
    const payload = {
      name: val('name'),
      ...(!channel ? { type: kind } : {}),
      config:
        kind === 'ntfy'
          ? {
              serverUrl: val('url'),
              topic: val('topic'),
              ...(val('priority') ? { priority: Number(val('priority')) } : {}),
            }
          : { url: val('url'), ...(val('header') ? { secretHeader: val('header') } : {}) },
      ...(clear ? { secret: null } : val('secret') ? { secret: val('secret') } : {}),
    };
    holdAtOpener();
    setBusy(true);
    setError(null);
    try {
      const res = await request<{ channel: Channel }>(
        channel ? 'PATCH' : 'POST',
        channel ? `/channels/${channel.id}` : '/channels',
        payload,
      );
      changed(res.channel);
      setOpen(false);
      setClear(false);
      setSecretTyped(false);
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <div className="actions">
        <Button
          ref={opener}
          about={name}
          onClick={() => {
            holdAtForm();
            setOpen(true);
            setError(null);
            setClear(false);
          }}
        >
          {title}
        </Button>
      </div>
    );
  return (
    <Form
      ref={form}
      tabIndex={-1}
      aria-label={name === undefined ? title : t.about(title, name)}
      className={channel ? 'channel-form' : 'card channel-form'}
      onSubmit={save}
    >
      <fieldset>
        <legend>{title}</legend>
        {!channel && (
          <label>
            {t.channelType}
            <select value={kind} disabled={busy} onChange={(e) => setKind(e.target.value)}>
              <option value="webhook">Webhook</option>
              <option value="ntfy">ntfy</option>
            </select>
          </label>
        )}
        <label>
          {t.channelName}
          <input name="name" defaultValue={channel?.name} readOnly={busy} required maxLength={80} />
        </label>
        <label>
          {kind === 'ntfy' ? t.ntfyServer : t.webhookUrl}
          <input
            name="url"
            type="url"
            readOnly={busy}
            required
            defaultValue={config?.serverUrl ?? config?.url}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
        {kind === 'ntfy' ? (
          <>
            <label>
              {t.ntfyTopic}
              <input name="topic" required readOnly={busy} defaultValue={config?.topic} />
            </label>
            <label>
              {t.ntfyPriority}
              <input
                name="priority"
                type="number"
                min="1"
                max="5"
                readOnly={busy}
                defaultValue={config?.priority}
              />
            </label>
          </>
        ) : (
          <label>
            {t.secretHeader}
            <input
              name="header"
              readOnly={busy}
              defaultValue={config?.secretHeader ?? 'X-Agentic-Dasher-Secret'}
            />
          </label>
        )}
        <label>
          {kind === 'ntfy' ? t.ntfyToken : t.webhookSecret}
          <input
            name="secret"
            type="password"
            autoComplete="new-password"
            disabled={clear}
            readOnly={busy}
            onChange={(e) => setSecretTyped(e.target.value !== '')}
          />
        </label>
        <Message kind="warn" text={leaves ? t.channelSecretOtherServer(from ?? t.unknown) : null} />
        {channel?.hasSecret && (
          <>
            <small>{t.keepChannelSecret}</small>
            <label className="inline">
              <input
                type="checkbox"
                checked={clear}
                // It has no `readOnly`, and can have the focus: Enter in it sends the form.
                aria-disabled={busy || undefined}
                onChange={(e) => !busy && setClear(e.target.checked)}
              />
              {t.clearChannelSecret}
            </label>
          </>
        )}
        <div className="actions">
          <Button type="submit" closed={busy} about={about}>
            {t.save}
          </Button>
          <Button
            closed={busy}
            about={about}
            onClick={() => {
              holdAtOpener();
              setOpen(false);
              setAddress(null);
              setSecretTyped(false);
            }}
          >
            {t.cancelChannel}
          </Button>
        </div>
        <Message kind="error" text={error} />
      </fieldset>
    </Form>
  );
}

export function ChannelRow({
  channel,
  name,
  changed,
}: {
  channel: Channel;
  name: string;
  changed: Props['changed'];
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  async function act(action: 'test' | 'enable' | 'disable' | 'remove') {
    if (action === 'remove' && !window.confirm(t.confirmChannelRemoval(channel.name))) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setTesting(action === 'test' && channel.type !== 'in_app');
    const base = `/channels/${channel.id}`;
    try {
      if (action === 'test') {
        const { outcome } = await request<{
          outcome: { attempt: { kind: string; status?: number }; errorClass: string | null };
        }>('POST', `${base}/test`, {});
        const attempt = outcome.attempt;
        if (attempt.kind === 'accepted') setResult(t.testResult(attempt.kind));
        else if (attempt.kind === 'unanswered') setError(t.testUnanswered);
        else
          setError(
            t.testResult(
              attempt.status ? `HTTP ${attempt.status}` : (outcome.errorClass ?? attempt.kind),
            ),
          );
      } else {
        const res = await request<{ channel: Channel }>(
          action === 'remove' ? 'DELETE' : 'POST',
          action === 'remove' ? base : `${base}/${action}`,
          {},
        );
        changed(res.channel);
      }
    } catch (err) {
      setError(describeFailure(err));
    } finally {
      setBusy(false);
      setTesting(false);
    }
  }
  // Nothing is sent to a channel that is off.
  const refused = channel.enabled ? channel.refused : null;
  return (
    <li className="card">
      <strong>{channel.name}</strong> <span className="badge">{channel.type}</span>{' '}
      <span className="badge">{channel.enabled ? t.enabled : t.disabled}</span>
      <Message
        kind="warn"
        text={refused ? t.channelRefused(refused.messages, formatTime(refused.since)) : null}
      />
      <div className="actions">
        <Button closed={busy} about={name} onClick={() => act('test')}>
          {t.test}
        </Button>
        {channel.type !== 'in_app' && (
          <>
            <Button
              closed={busy}
              about={name}
              onClick={() => act(channel.enabled ? 'disable' : 'enable')}
            >
              {channel.enabled ? t.disableChannel : t.enableChannel}
            </Button>
            <Button closed={busy} about={name} onClick={() => act('remove')}>
              {t.removeChannel}
            </Button>
          </>
        )}
      </div>
      {(channel.type === 'ntfy' || channel.type === 'webhook') && (
        <ChannelForm changed={changed} channel={channel} name={name} />
      )}
      <Message kind="warn" text={channel.secretCleared ? t.channelSecretCleared : null} />
      <Message kind="muted" text={testing ? t.testWaiting : null} />
      <Message kind="ok" text={result} />
      <Message kind="error" text={error} />
    </li>
  );
}
