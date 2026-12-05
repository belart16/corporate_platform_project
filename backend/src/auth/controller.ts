import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser, login, logout, profile } from './session.js';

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
    return profile(await currentUser(request));
  }
}
