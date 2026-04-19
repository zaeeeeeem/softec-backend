import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import * as express from 'express';
import { AppModule } from './app.module';
import { buildValidationPipe } from './common/pipes/validation.pipe';
import { ConfigService } from '@nestjs/config';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ApiErrorField, ApiErrorResponse } from './common/swagger/api-error-response.dto';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });

  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));
  app.enableShutdownHooks();
  app.use(express.json({ limit: '1mb' }));

  const config = app.get(ConfigService);
  const apiPrefix = config.get<string>('app.apiPrefix');
  const corsOrigin = config.get<string>('app.corsOrigin');
  const rateWindowMs = config.get<number>('app.rateLimitWindowMs');
  const rateMax = config.get<number>('app.rateLimitMaxRequests');

  app.setGlobalPrefix(apiPrefix ?? 'api/v1');

  app.enableCors({
    origin: corsOrigin?.split(',').map((value) => value.trim()),
    credentials: true,
  });

  app.use(helmet());
  app.use(
    rateLimit({
      windowMs: rateWindowMs ?? 15 * 60 * 1000,
      max: rateMax ?? 100,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );

  app.useGlobalPipes(buildValidationPipe());

// Swagger UI — development only
  if (process.env.NODE_ENV !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Persona Finance API')
      .setDescription(
        'Multi-tenant finance system. Standard error response format includes: ' +
          '`statusCode`, `message`, `errors[]`, `timestamp`, `path`, `requestId`.',
      )
      .setVersion('1.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'Authorization',
          in: 'header',
        },
        'bearer',
      )
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig, {
      extraModels: [ApiErrorResponse, ApiErrorField],
    });
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = config.get<number>('app.port') ?? 3000;
  console.log("Starting server on port " + port);
  await app.listen(port);
}

bootstrap();
