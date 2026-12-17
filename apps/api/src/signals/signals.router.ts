import { Inject } from "@nestjs/common";
import {
	Ctx,
	Input,
	Mutation,
	Query,
	Router,
	UseMiddlewares,
} from "nestjs-trpc";
import type { z } from "zod";
import type { AuthedTrpcContext } from "../trpc/context.types";
import { AuthMiddleware } from "../trpc/middlewares/auth.middleware";
import { SessionOnlyMiddleware } from "../trpc/middlewares/session-only.middleware";
import { restMeta } from "../trpc/openapi";
import {
	dealsUpdatedSinceInput,
	dealsUpdatedSinceOutput,
	signalsStatusOutput,
	signalsTokenOutput,
} from "./signals.contracts";
import { SignalsDealsService } from "./signals-deals.service";
import { SignalsTokenService } from "./signals-token.service";

@Router({ alias: "signals" })
export class SignalsRouter {
	constructor(
		@Inject(SignalsDealsService) private readonly deals: SignalsDealsService,
		@Inject(SignalsTokenService) private readonly tokens: SignalsTokenService,
	) {}

	@Query({
		input: dealsUpdatedSinceInput,
		output: dealsUpdatedSinceOutput,
		meta: restMeta("GET", "/signals/deals", ["Signals"]),
	})
	@UseMiddlewares(AuthMiddleware)
	async dealsUpdatedSince(
		@Input() input: z.infer<typeof dealsUpdatedSinceInput>,
	) {
		return this.deals.updatedSince(input);
	}

	@Query({
		output: signalsStatusOutput,
		meta: restMeta("GET", "/signals/status", ["Signals"]),
	})
	@UseMiddlewares(AuthMiddleware)
	async status() {
		return this.tokens.status();
	}

	@Mutation({
		output: signalsTokenOutput,
		meta: restMeta("POST", "/signals/token", ["Signals"]),
	})
	@UseMiddlewares(AuthMiddleware, SessionOnlyMiddleware)
	async token(@Ctx() ctx: AuthedTrpcContext) {
		return this.tokens.issue(ctx.user);
	}
}
