import { useEffect, useState } from 'react';
import { dayLabel, messageDate, timeLabel, type Conversation, type Message, type Request } from './chat-history';
import { Avatar, Badge, Icon } from './ui';

export type Channel = { id: number; name: string; private: boolean };
export type DirectChat = { kind: 'direct'; anchor: number; conversation: Conversation; latest?: Message };
export type ChannelChat = { kind: 'channel'; id: number; topic?: string; create?: boolean };
export type ChatTarget = DirectChat | ChannelChat | { kind: 'new' };
export type TopicUnread = { name: string; count: number };

export function conversationTitle(conversation: Conversation) {
  return conversation.other_participants.join(', ') || 'Избранное';
}

export function isGroup(conversation: Conversation) {
  return conversation.key.split(',').length > 2;
}

export function topicKey(topic: string) {
  return topic.toLowerCase();
}

export function chatKey(target: ChatTarget) {
  if (target.kind === 'direct') return 'direct:' + target.conversation.key;
  if (target.kind === 'channel') return `channel:${target.id}:${target.create ? 'new' : 'topic:' + topicKey(target.topic ?? '')}`;
  return 'new';
}

export function pinKey(target: DirectChat | ChannelChat) {
  return target.kind === 'direct' ? chatKey(target) : 'channel:' + target.id;
}

export function PinButton({ pinned, channel, name, toggle }: { pinned: boolean; channel: boolean; name?: string; toggle: () => void }) {
  const label = `${pinned ? 'Открепить' : 'Закрепить'} ${channel ? 'канал' : 'чат'}${name ? ` «${name}»` : ''}`;
  return <button className="secondary icon-button chat-pin" type="button" aria-label={label} title={label}
    data-pinned={pinned} onClick={toggle}><Icon name="pin" /></button>;
}

function RowAside({ latest, unread }: { latest?: Message; unread: number }) {
  const date = latest && messageDate(latest);
  return <span className="chat-row-aside">
    {date && <time dateTime={date.toISOString()} title={dayLabel.format(date)}>{timeLabel.format(date)}</time>}
    {unread > 0 && <Badge tone="info">{unread}</Badge>}
  </span>;
}

function unreadDescription(count: number) {
  return count > 0 ? `Непрочитанных: ${count}` : undefined;
}

function preview(message: Message) {
  return message.sender + ': ' + (message.content.trim() || (message.files.length ? 'Вложение' : 'Сообщение'));
}

export function DirectEntry({ item, active, disabled, unread, pinned, togglePin, choose }: { item: DirectChat;
  active: boolean; disabled: boolean; unread: number; pinned: boolean; togglePin?: () => void; choose: (button: HTMLButtonElement) => void;
}) {
  const name = conversationTitle(item.conversation);
  const kind = isGroup(item.conversation) ? 'Группа' : 'Личная беседа';
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={active || undefined}>
      <button className="chat-row" type="button" aria-label={kind + ': ' + name} disabled={disabled} aria-description={unreadDescription(unread)}
        aria-current={active ? 'page' : undefined} onClick={event => choose(event.currentTarget)}>
        <Avatar name={name} />
        <span className="chat-row-text">
          <strong>{name}</strong>
          {item.latest && <small>{preview(item.latest)}</small>}
        </span>
        <RowAside latest={item.latest} unread={unread} />
      </button>
      {togglePin && <PinButton pinned={pinned} channel={false} name={name} toggle={togglePin} />}
    </div>
  </li>;
}

export function ChannelEntry({ channel, expanded, active, latest, unread, pinned, disabled, togglePin, request, fail, toggle, choose }: {
  channel: Channel; expanded: boolean; active?: ChannelChat; latest?: Message; unread: TopicUnread[]; pinned: boolean; disabled: boolean;
  togglePin?: () => void; request: Request; fail: (error: unknown) => void; toggle: () => void;
  choose: (topic: string | null, button: HTMLButtonElement) => void;
}) {
  const [topics, setTopics] = useState<string[]>();
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    void request<string[]>(`/channels/${channel.id}/topics`)
      .then(items => { if (current) setTopics(items); })
      .catch(error => { if (current) fail(error); });
    return () => { current = false; };
  }, [channel.id, expanded, latest?.id, request, fail]);
  const listId = 'channel-topics-' + channel.id;
  const totalUnread = unread.reduce((total, topic) => total + topic.count, 0);
  const description = [channel.private ? 'Закрытый канал' : undefined, unreadDescription(totalUnread)].filter(Boolean).join('. ');
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={Boolean(active && !expanded) || undefined}>
      <button className="chat-row channel-toggle" type="button" aria-label={channel.name} aria-expanded={expanded}
        aria-controls={listId} aria-description={description || undefined} onClick={toggle}>
        <Avatar name={channel.name} />
        <span className="chat-row-text">
          <strong>{channel.name}{channel.private && <span className="chat-private" title="Закрытый канал"><Icon name="lock" /></span>}</strong>
          {latest && <small>{preview(latest)}</small>}
        </span>
        <RowAside latest={latest} unread={totalUnread} />
        <span className="chat-chevron"><Icon name="chevron" /></span>
      </button>
      {togglePin && <PinButton pinned={pinned} channel name={channel.name} toggle={togglePin} />}
    </div>
    <ul className="chat-topics" id={listId} hidden={!expanded}>
      {topics === undefined && <li><small role="status">Загрузка тем…</small></li>}
      {topics?.map(topic => {
        const key = topicKey(topic);
        const count = unread.find(item => topicKey(item.name) === key)?.count ?? 0;
        return <li key={topic}>
          <button className="chat-topic-row" type="button" aria-label={topic || 'Общий чат'} disabled={disabled} aria-description={unreadDescription(count)}
            aria-current={active?.topic !== undefined && topicKey(active.topic) === key ? 'page' : undefined}
            onClick={event => choose(topic, event.currentTarget)}>
            <span className="chat-row-text">{topic || 'Общий чат'}</span>
            <RowAside latest={latest && topicKey(latest.topic) === key ? latest : undefined} unread={count} />
          </button>
        </li>;
      })}
      <li><button className="chat-topic-row chat-create-topic" type="button" disabled={disabled} onClick={event => choose(null, event.currentTarget)}>
        <Icon name="plus" />Новая тема
      </button></li>
    </ul>
  </li>;
}
