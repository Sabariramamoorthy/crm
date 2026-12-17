import { Module } from "@nestjs/common";
import { AgentModule } from "../agent/agent.module";
import { TrpcModule } from "../trpc/trpc.module";
import { SignalsController, SignedRequestReader } from "./signals.controller";
import { SignalsRouter } from "./signals.router";
import { SignalsDealsService } from "./signals-deals.service";
import { SignalsInboundService } from "./signals-inbound.service";
import { SignalsTokenService } from "./signals-token.service";

@Module({
	imports: [TrpcModule, AgentModule],
	controllers: [SignalsController],
	providers: [
		SignedRequestReader,
		SignalsInboundService,
		SignalsDealsService,
		SignalsTokenService,
		SignalsRouter,
	],
})
export class SignalsModule {}
