# Verify delivery in the recipient's mailbox via the real IMAP socket.
require 'net/imap'

data = JSON.parse($stdin.read)
expected = data.fetch('expected')
20.times do
  inbox = Net::IMAP.new('greenmail', port: 3143)
  inbox.login('sender', data.fetch('password'))
  inbox.select('INBOX')
  messages = inbox.search(['ALL']).flat_map do |id|
    inbox.fetch(id, ['BODY.PEEK[]']).map { |entry| Mail.read_from_string(entry.attr.fetch('BODY[]')) }
  end
  inbox.logout
  inbox.disconnect
  matches = expected.map do |reply|
    messages.select do |message|
      message.from&.include?(reply.fetch('from')) &&
        message.body.decoded.b.include?(reply.fetch('body').b) &&
        Array(message.in_reply_to).include?("fixture-#{reply.fetch('from').split('@').first}-e00@example.test")
    end
  end
  if matches.all? { |entries| entries.size == 1 }
    puts "PASS T-007: IMAP подтвердил #{expected.length} ожидаемых ответов, In-Reply-To и отсутствие дублей."
    exit
  end
  sleep 2
end
abort 'T-007: ожидаемые ответы, цепочки или число доставок не совпали'
