import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser, login, logout } from './session.js';

@Controller('api/v1')
export class AuthController {
  @Post('auth/login')
  login(@Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse, @Body() body: unknown) {
    return login(request, response, body);
  }

  @Post('auth/logout')
  logout(@Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse) {
    return logout(request, response);
  }

  @Get('me')
  async me(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return { id: user.id, email: user.email, display_name: user.display_name };
  }
}
