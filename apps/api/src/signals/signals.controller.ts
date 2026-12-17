import type { IncomingMessage } from "node:http";
import {
	BadRequestException,
	Controller,
	Headers,
	HttpCode,
	Injectable,
	Logger,
	Param,
	PayloadTooLargeException,
	Post,
	Req,
	ServiceUnavailableException,
	UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
	ApiHeader,
	ApiOkResponse,
	ApiOperation,
	ApiParam,
	ApiServiceUnavailableResponse,
	ApiTags,
	ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import { AllowAnonymous } from "@thallesp/nestjs-better-auth";
import type { z } from "zod";
import type { EnvironmentVariables } from "../config/env.validation";
import {
	attachSignalRequest,
	LEAD_QUALIFIED,
	leadQualifiedEvent,
	signalEventEnvelope,
} from "./signals.contracts";
import { SIGNALS } from "./signals-config";
import { SignalsInboundService } from "./signals-inbound.service";
import { isValidSignature, readRawBody } from "./signature";

@Injectable()
export class SignedRequestReader {
	private readonly logger = new Logger(SignedRequestReader.name);
	private readonly secret: string | null;

	constructor(config: ConfigService<EnvironmentVariables, true>) {
		this.secret =
			config.get("SIGNALS_WEBHOOK_SECRET", { infer: true })?.trim() || null;
	}

	async read<Schema extends z.ZodType>(
		request: IncomingMessage,
		signature: string | undefined,
		schema: Schema,
	): Promise<z.infer<Schema>> {
		if (!this.secret) {
			this.logger.warn({
				message: "SIGNALS_WEBHOOK_SECRET is not set. The request is refused.",
			});
			throw new ServiceUnavailableException("Signals is not configured.");
		}

		const body = await readRawBody(request);

		if (!body) {
			throw new PayloadTooLargeException("The body is missing or too large.");
		}

		if (!isValidSignature(this.secret, body, signature)) {
			throw new UnauthorizedException("The signature does not match.");
		}

		let json: unknown;
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			throw new BadRequestException("The body is not JSON.");
		}

		const parsed = schema.safeParse(json);

		if (!parsed.success) {
			throw new BadRequestException(
				parsed.error.issues
					.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
					.join("; "),
			);
		}

		return parsed.data;
	}
}

@ApiTags("Signals")
@ApiHeader({
	name: SIGNALS.webhook.signatureHeader,
	description:
		"Hex HMAC-SHA256 of the raw body, keyed by SIGNALS_WEBHOOK_SECRET.",
	required: true,
})
@ApiUnauthorizedResponse({ description: "The signature did not match." })
@ApiServiceUnavailableResponse({
	description: "SIGNALS_WEBHOOK_SECRET is not set.",
})
@Controller("api")
export class SignalsController {
	constructor(
		private readonly reader: SignedRequestReader,
		private readonly inbound: SignalsInboundService,
	) {}

	@Post("signals/events")
	@AllowAnonymous()
	@HttpCode(200)
	@ApiOperation({ summary: "Receive an event from Closer Signals" })
	@ApiOkResponse({
		description:
			"For lead.qualified, the contact and company the signal is filed on. Other events are acknowledged and ignored.",
	})
	async event(
		@Req() request: IncomingMessage,
		@Headers(SIGNALS.webhook.signatureHeader) signature?: string,
	) {
		const envelope = await this.reader.read(
			request,
			signature,
			signalEventEnvelope,
		);

		if (envelope.event !== LEAD_QUALIFIED) {
			return { ignored: true, event: envelope.event };
		}

		const parsed = leadQualifiedEvent.safeParse(envelope);

		if (!parsed.success) {
			throw new BadRequestException(
				parsed.error.issues
					.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
					.join("; "),
			);
		}

		return this.inbound.leadQualified(parsed.data);
	}

	@Post("deals/:dealId/signals")
	@AllowAnonymous()
	@HttpCode(200)
	@ApiOperation({ summary: "Attach a signal to a deal as influenced" })
	@ApiParam({ name: "dealId", description: "The deal's id." })
	@ApiOkResponse({ description: "The link, with the kind it now has." })
	async attach(
		@Param("dealId") dealId: string,
		@Req() request: IncomingMessage,
		@Headers(SIGNALS.webhook.signatureHeader) signature?: string,
	) {
		const input = await this.reader.read(
			request,
			signature,
			attachSignalRequest,
		);

		return this.inbound.attachToDeal(dealId, input);
	}
}
