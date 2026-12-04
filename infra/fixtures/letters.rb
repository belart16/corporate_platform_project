# Send only synthetic fixtures over SMTP to GreenMail in the internal network.
require 'net/smtp'

addresses = %w[info marketing]
addresses.each do |name|
  address = "#{name}@example.test"
  next if Ticket.exists?(title: "E00 #{name} — синтетическое письмо")

  message = Mail.new
  message.from = 'sender@example.test'
  message.to = address
  message.subject = "E00 #{name} — синтетическое письмо"
  message.message_id = "fixture-#{name}-e00@example.test"
  message.text_part = Mail::Part.new do
    content_type 'text/plain; charset=UTF-8'
    body 'Синтетическое письмо для проверки поручения.'
  end
  message.add_file(filename: 'reference.txt', content: 'Синтетическое вложение для исполнителя.')
  message.add_file(filename: 'unshared.txt', content: 'Синтетическое вложение без выдачи доступа.')
  Net::SMTP.start('greenmail', 3025) { |smtp| smtp.send_message(message.encoded, 'sender@example.test', address) }
end
Channel.where(area: 'Email::Account', active: true).find_each { |channel| channel.fetch(true) }
addresses.each do |name|
  abort "Тестовое письмо не появилось в Zammad для ящика #{name}." unless Ticket.exists?(title: "E00 #{name} — синтетическое письмо")
end
puts 'Оба синтетических письма приняты Zammad через IMAP.'
