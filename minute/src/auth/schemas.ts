import { z } from "zod";
import { AuthError } from "./errors.js";

/// @brief Request body schema for account signup.
export const signupSchema = z.object({
  email: z.string().trim().email("Enter a valid email address."),
  password: z.string().min(1, "Password is required."),
});

/// @brief Validated signup request payload.
export type SignupInput = z.infer<typeof signupSchema>;

/// @brief Request body schema for verifying a signup or login OTP code.
export const verifyOtpSchema = z.object({
  challengeId: z.string().trim().min(1, "Challenge id is required."),
  code: z.string().trim().regex(/^\d{6}$/, "Enter a 6-digit verification code."),
});

/// @brief Validated OTP verification payload.
export type VerifyOtpInput = z.infer<typeof verifyOtpSchema>;

/// @brief Request body schema for resending an OTP code.
export const resendOtpSchema = z.object({
  challengeId: z.string().trim().min(1, "Challenge id is required."),
});

/// @brief Validated OTP resend payload.
export type ResendOtpInput = z.infer<typeof resendOtpSchema>;

/// @brief Request body schema for password login.
export const loginSchema = z.object({
  identifier: z.string().trim().min(1, "Email or username is required."),
  password: z.string().min(1, "Password is required."),
});

/// @brief Validated login request payload.
export type LoginInput = z.infer<typeof loginSchema>;

/// @brief Request body schema for requesting account deletion.
export const deleteAccountRequestSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required."),
});

/// @brief Validated account deletion re-authentication payload.
export type DeleteAccountRequestInput = z.infer<typeof deleteAccountRequestSchema>;

/// @brief Request body schema for updating the signed-in user's username.
export const updateUsernameSchema = z.object({
  username: z.string().trim().min(1, "Username is required."),
});

/// @brief Validated username update payload.
export type UpdateUsernameInput = z.infer<typeof updateUsernameSchema>;

/// @brief OAuth provider name accepted by authentication routes.
export const oauthProviderSchema = z.enum(["google", "github"]);

/// @brief Validated OAuth provider name.
export type OAuthProviderName = z.infer<typeof oauthProviderSchema>;

/// @brief Request query schema for OAuth callback parameters.
export const oauthCallbackSchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
});

/// @brief Parses unknown input against a Zod schema at the request boundary.
/// @param schema Zod schema to validate against.
/// @param input Raw request payload.
/// @return Parsed and typed value.
/// @throws AuthError with code VALIDATION_ERROR when validation fails.
export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new AuthError("VALIDATION_ERROR", first?.message ?? "Invalid request.");
  }
  return result.data;
}
