import { useEffect, useState } from 'react';
import { dayLabel, messageDate, timeLabel, type Conversation, type Message, type Request } from './chat-history';
import { Avatar, Badge, Icon } from './ui';

export type Channel = { id: number; name: string; private: boolean; kind?: 'group' | 'channel'; managed?: boolean;
  canManage?: boolean; avatar?: string | null; historyForNewMembers?: boolean; member?: false };
export type DirectChat = { kind: 'direct'; anchor: number; conversation: Conversation; latest?: Message };
export type ChannelChat = { kind: 'channel'; id: number; topic?: string };
export type Contact = { id: string; display_name: string };
export type ChatTarget = DirectChat | ChannelChat | { kind: 'contact'; person: Contact };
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
  if (target.kind === 'channel') return `channel:${target.id}:topic:${topicKey(target.topic ?? '')}`;
  return 'contact:' + target.person.id;
}

export function pinKey(target: DirectChat | ChannelChat) {
  return target.kind === 'direct' ? chatKey(target) : 'channel:' + target.id;
}

export function RoomAvatar({name, avatar}: {name: string; avatar?: string | null}) {
  if (avatar?.startsWith('data:image/jpeg;base64,')) return <img alt="" className="avatar chat-room-image" src={avatar} />;
  return <span className="chat-avatar-tint" data-tint={avatar}><Avatar name={name} /></span>;
}

export type RowMenu = (trigger: HTMLElement, point?: {x: number; y: number}) => void;

function rowMenu(menu: RowMenu) {
  return {
    onContextMenu(event: React.MouseEvent<HTMLButtonElement>) {
      event.preventDefault();
      menu(event.currentTarget, {x: event.clientX, y: event.clientY});
    },
    onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        menu(event.currentTarget);
      }
    }
  };
}

function RowAside({ latest, unread, pinned }: { latest?: Message; unread: number; pinned?: boolean }) {
  const date = latest && messageDate(latest);
  return <span className="chat-row-aside">
    {date && <time dateTime={date.toISOString()} title={dayLabel.format(date)}>{timeLabel.format(date)}</time>}
    <span className="chat-row-indicators">{pinned && <span className="chat-pin-mark" title="Закреплено"><Icon name="pin" /></span>}
      {unread > 0 && <Badge tone="info">{unread}</Badge>}</span>
  </span>;
}

function unreadDescription(count: number) {
  return count > 0 ? `Непрочитанных: ${count}` : undefined;
}

function preview(message: Message) {
  return message.sender + ': ' + (message.content.trim() || (message.files.length ? 'Вложение' : 'Сообщение'));
}

export function DirectEntry({ item, active, disabled, unread, pinned, menu, choose }: { item: DirectChat;
  active: boolean; disabled: boolean; unread: number; pinned: boolean; menu: RowMenu; choose: (button: HTMLButtonElement) => void;
}) {
  const name = conversationTitle(item.conversation);
  const kind = isGroup(item.conversation) ? 'Группа' : 'Личная беседа';
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={active || undefined}>
      <button className="chat-row" type="button" aria-label={kind + ': ' + name} disabled={disabled} aria-description={unreadDescription(unread)}
        aria-current={active ? 'page' : undefined} aria-haspopup="menu" {...rowMenu(menu)} onClick={event => choose(event.currentTarget)}>
        <Avatar name={name} />
        <span className="chat-row-text">
          <strong>{name}</strong>
          {item.latest && <small>{preview(item.latest)}</small>}
        </span>
        <RowAside latest={item.latest} unread={unread} pinned={pinned} />
      </button>
    </div>
  </li>;
}

export function ChannelEntry({ channel, expanded, active, latest, unread, pinned, disabled, menu, request, fail, toggle, choose, revision, topicForm }: {
  channel: Channel; expanded: boolean; active?: ChannelChat; latest?: Message; unread: TopicUnread[]; pinned: boolean; disabled: boolean;
  choose: (topic: string | null, button: HTMLButtonElement) => void;
  menu: RowMenu; request: Request; fail: (error: unknown) => void; toggle: (button: HTMLButtonElement) => void; revision: number;
  topicForm?: React.ReactNode;
}) {
  const [topics, setTopics] = useState<string[]>();
  const expandable = channel.kind !== 'group' && channel.member !== false;
  useEffect(() => {
    if (!expanded || !expandable) return;
    let current = true;
    void request<string[]>(`/channels/${channel.id}/topics`)
      .then(items => { if (current) setTopics(items); })
      .catch(error => { if (current) fail(error); });
    return () => { current = false; };
  }, [channel.id, expanded, expandable, latest?.id, request, fail, revision]);
  const listId = 'channel-topics-' + channel.id;
  const totalUnread = unread.reduce((total, topic) => total + topic.count, 0);
  const description = [channel.private ? 'Закрытый канал' : undefined, unreadDescription(totalUnread)].filter(Boolean).join('. ');
  return <li className="chat-entry">
    <div className="chat-entry-row" data-current={Boolean(active && !expanded) || undefined}>
      <button className="chat-row channel-toggle" type="button" aria-label={channel.name} aria-expanded={expandable ? expanded : undefined}
        aria-current={!expandable && active ? 'page' : undefined} aria-haspopup="menu" {...rowMenu(menu)}
        aria-controls={expandable ? listId : undefined} aria-busy={expanded && topics === undefined || undefined}
        aria-description={description || undefined} onClick={event => toggle(event.currentTarget)}>
        <RoomAvatar name={channel.name} avatar={channel.avatar} />
        <span className="chat-row-text">
          <strong>{channel.name}{channel.private && <span className="chat-private" title="Закрытый канал"><Icon name="lock" /></span>}</strong>
          {channel.member === false ? <small>Управление</small> : latest && <small>{preview(latest)}</small>}
        </span>
        <RowAside latest={latest} unread={totalUnread} pinned={pinned} />
        {expandable && <span className="chat-chevron"><Icon name="chevron" /></span>}
      </button>
    </div>
    {expandable && <ul className="chat-topics" id={listId} hidden={!expanded || topics === undefined}>
      {topics?.map(topic => {
        const key = topicKey(topic);
        const count = unread.find(item => topicKey(item.name) === key)?.count ?? 0;
        return <li key={topic}>
          <button className="chat-topic-row" type="button" aria-label={topic || 'Общий чат'} disabled={disabled} aria-description={unreadDescription(count)}
            aria-current={active?.topic !== undefined && topicKey(active.topic) === key ? 'page' : undefined}
            onClick={event => choose(topic, event.currentTarget)}>
            <span className="chat-row-text" title={topic}>{topic || 'Общий чат'}</span>
            <RowAside latest={latest && topicKey(latest.topic) === key ? latest : undefined} unread={count} />
          </button>
        </li>;
      })}
      <li><button className="chat-topic-row chat-create-topic" type="button" aria-expanded={Boolean(topicForm)}
        disabled={disabled} onClick={event => choose(null, event.currentTarget)}>
        <Icon name="plus" />Новая тема
      </button>{topicForm}</li>
    </ul>}
  </li>;
}
