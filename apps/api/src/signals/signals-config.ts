const SECOND_MS = 1000;
const MINUTE_SECONDS = 60;
const KIBIBYTE = 1024;

export const SIGNALS = {
	token: {
		audience: "closer-signals",
		ttlSeconds: 5 * MINUTE_SECONDS,
		secondMs: SECOND_MS,
	},
	webhook: {
		signatureHeader: "x-signature",
		signaturePrefix: "sha256=",
		maxBodyBytes: 256 * KIBIBYTE,
		minSecretLength: 32,
	},
	deals: {
		defaultLimit: 200,
		maxLimit: 500,
	},
} as const;
