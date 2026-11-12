import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { ApiKeyGuard, CurrentTenant, type TenantContext } from '../auth/api-key.guard.js';
import { PARSERS } from './ingestion.queue.js';
import { IngestionService, type RegisterResult } from './ingestion.service.js';

const uploadBody = z.object({ source: z.enum(['courier_a', 'courier_b', 'psp_x']) });
const idParam = z.uuid();

@Controller('v1/ingestions')
@UseGuards(ApiKeyGuard)
export class IngestionController {
  constructor(private readonly ingestion: IngestionService) {}

  /** 202 for a new file, 200 with duplicate=true for bytes already ingested. */
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @CurrentTenant() tenant: TenantContext,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RegisterResult> {
    try {
      if (!file) throw new BadRequestException('file is required');
      if (file.size === 0) throw new BadRequestException('file is empty');
      const parsed = uploadBody.safeParse(body);
      if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
      if (!PARSERS[parsed.data.source]) {
        throw new BadRequestException(`source ${parsed.data.source} is not supported yet`);
      }

      const result = await this.ingestion.register(tenant.id, parsed.data.source, file);
      res.status(result.duplicate ? 200 : 202);
      return result;
    } finally {
      // The stored copy is a hard link, so removing the temp name never touches it.
      if (file) await rm(file.path, { force: true });
    }
  }

  @Get(':id')
  async get(@CurrentTenant() tenant: TenantContext, @Param('id') id: string) {
    if (!idParam.safeParse(id).success) throw new BadRequestException('id must be a uuid');
    return this.ingestion.get(tenant.id, id);
  }
}
