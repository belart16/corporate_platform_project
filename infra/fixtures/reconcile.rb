# Generate one SMTP letter while the fixture's webhook is temporarily disabled.
require 'net/smtp'
require 'securerandom'

trigger = Trigger.find_by!(name: 'E00 inbound mail')
group = Group.find_by!(name: 'E00 marketing')
channel = Channel.find_by!(group: group, area: 'Email::Account')
marker = SecureRandom.uuid
subject = "E00 reconcile #{marker}"
active = trigger.active
begin
  trigger.update!(active: false)
  message = Mail.new(
    from: 'sender@example.test', to: 'marketing@example.test',
    subject: subject, charset: 'UTF-8', body: 'Синтетическое письмо для сверки.'
  )
  message.message_id = "reconcile-#{marker}@example.test"
  Net::SMTP.start('greenmail', 3025) { |smtp| smtp.send_message(message.encoded, 'sender@example.test', 'marketing@example.test') }
  channel.fetch(true)
  ticket = Ticket.find_by!(group: group, title: subject)
  puts "E00_RECONCILE=#{ticket.id}"
ensure
  trigger.update!(active: active)
end
