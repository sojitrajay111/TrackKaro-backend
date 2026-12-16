import { Body, Controller, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { CurrentUser, CurrentUserPayload } from '@/common/decorators/current-user.decorator';
import { AssistantService } from './assistant.service';
import { ScanBillDto } from './dto/scan-bill.dto';
import { ParseTaskDto, TranscribeDto } from './dto/parse-task.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { SmartParseDto } from './dto/smart-parse.dto';
import { VoiceIntentDto } from './dto/voice-intent.dto';

// Every route here can call paid AI APIs, so each gets its own limit below the global 100/min.
const AI_THROTTLE = { default: { limit: 30, ttl: 60_000 } };
const HEAVY_AI_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

@Throttle(AI_THROTTLE)
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistantService: AssistantService) {}

  @Post('messages')
  sendMessage(@CurrentUser() user: CurrentUserPayload, @Body() dto: SendMessageDto) {
    return this.assistantService.generateReply(user.userId, dto.text, dto.today);
  }

  @Throttle(HEAVY_AI_THROTTLE)
  @Post('scan-bill')
  scanBill(@CurrentUser() _user: CurrentUserPayload, @Body() dto: ScanBillDto) {
    return this.assistantService.scanBill(dto.imageBase64, dto.mimeType);
  }

  /** Reminder / to-do sentence → task fields (and the created task with autoSave). */
  @Post('parse-task')
  parseTask(@CurrentUser() user: CurrentUserPayload, @Body() dto: ParseTaskDto) {
    return this.assistantService.parseTask(user.userId, dto.text, dto.today, dto.autoSave);
  }

  /** Voice note recorded in the app → text. */
  @Throttle(HEAVY_AI_THROTTLE)
  @Post('transcribe')
  transcribe(@CurrentUser() _user: CurrentUserPayload, @Body() dto: TranscribeDto) {
    return this.assistantService.transcribe(dto.audioBase64, dto.mimeType);
  }

  /** The single voice page: a sentence (or a follow-up answer) → intent + fields. Saves nothing. */
  @Post('voice-intent')
  voiceIntent(@CurrentUser() user: CurrentUserPayload, @Body() dto: VoiceIntentDto) {
    return this.assistantService.understandVoice(user.userId, dto);
  }

  @Post('smart-parse')
  smartParse(@CurrentUser() user: CurrentUserPayload, @Body() dto: SmartParseDto) {
    return this.assistantService.parseAndProcessVoice(
      user.userId,
      dto.text,
      dto.mode,
      dto.autoSave,
    );
  }
}
