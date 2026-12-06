import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { keyFor, provisioner, zulip, zulipUserPassword } from './client.js';

export const channelStewardEmail = 'channel-steward@example.test';

export async function channelSteward() {
  try {
    const credential = await keyFor(channelStewardEmail, zulipUserPassword(channelStewardEmail));
    const user = await zulip<{ user_id: number; is_active: boolean; role: number }>('users/me', credential);
    if (!user.is_active || user.role !== 400) throw new ServiceUnavailableException('Учётная запись управления каналами недоступна');
    return { ...credential, externalId: user.user_id };
  } catch (error) {
    if (error instanceof BadRequestException || error instanceof NotFoundException) {
      throw new ServiceUnavailableException('Подготовьте учётную запись управления каналами Zulip');
    }
    throw error;
  }
}

export async function prepareChannelSteward() {
  const password = zulipUserPassword(channelStewardEmail);
  try {
    await keyFor(channelStewardEmail, password);
  } catch (error) {
    if (!(error instanceof BadRequestException || error instanceof NotFoundException)) throw error;
    await zulip('users', provisioner(), {
      method: 'POST', body: new URLSearchParams({ email: channelStewardEmail, full_name: 'Управление каналами', password })
    });
  }
  await channelSteward();
}
