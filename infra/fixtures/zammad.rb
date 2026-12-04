# Bootstrap of the isolated E00 service. Runtime application traffic uses the REST API.
require 'net/smtp'

data = JSON.parse($stdin.read)
UserInfo.current_user_id = 1
Setting.set('system_init_done', true)
Setting.set('api_token_access', true)
Setting.set('fqdn', 'zammad-nginx:8080')
Setting.set('http_type', 'http')
Trigger.where(name: 'auto reply (on new tickets)').find_each { |trigger| trigger.update!(active: false) }

groups = {}
%w[info marketing].each do |name|
  address = "#{name}@example.test"
  group = Group.find_or_create_by!(name: "E00 #{name}") do |record|
    record.active = true
    record.assignment_timeout = 0
    record.follow_up_possible = 'yes'
  end
  inbound = {
    adapter: 'imap',
    options: { host: 'greenmail', port: 3143, user: name, password: data.fetch('mail'), ssl: 'off', folder: 'INBOX' }
  }
  outbound = { adapter: 'smtp', options: { host: 'greenmail', port: 3025, enable_starttls_auto: false } }
  channel = Channel.find_by(area: 'Email::Account', group_id: group.id)
  if channel
    channel.update!(options: { inbound: inbound, outbound: outbound })
  else
    ::Service::Channel::Email::Create.execute(
      inbound_configuration: inbound, outbound_configuration: outbound,
      group: group, email_address: address, email_realname: "E00 #{name}", group_email_address: true
    )
  end
  groups[address] = group.id
end

agent = User.find_or_initialize_by(email: 'bridge@example.test')
agent.assign_attributes(firstname: 'Bridge', lastname: 'E00', login: 'bridge@example.test',
                        active: true, roles: [Role.find_by!(name: 'Agent')])
agent.password = data.fetch('agent') if agent.new_record?
agent.group_ids_access_map = groups.values.to_h { |id| [id, %w[read change]] }
agent.save!
integration = Token.find_or_create_by!(user_id: agent.id, action: 'api', name: 'E00 platform', persistent: true) do |token|
  token.preferences = { permission: { 'ticket.agent' => true } }
end

webhook = Webhook.find_or_create_by!(name: 'E00 incoming') do |hook|
  hook.endpoint = 'http://app:3000/internal/zammad/webhook'
  hook.active = true
  hook.signature_token = data.fetch('webhook')
end
Trigger.find_or_create_by!(name: 'E00 inbound mail') do |trigger|
  trigger.active = true
  trigger.condition = { 'ticket.action' => { operator: 'is', value: 'create' } }
  trigger.perform = { 'notification.webhook' => { webhook_id: webhook.id } }
end

puts JSON.generate({ token: integration.token, groups: groups })
