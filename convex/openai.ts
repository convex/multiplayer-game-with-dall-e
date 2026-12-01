"use node";
import { internal } from "./_generated/api";
import OpenAI from "openai";
import { action, internalAction } from "./_generated/server";
import { v } from "convex/values";
import { OptionResult } from "./round";

export const addOption = action({
  args: {
    gameId: v.optional(v.id("games")),
    roundId: v.id("rounds"),
    prompt: v.string(),
    sessionId: v.id("sessions"),
  },
  handler: async (
    ctx,
    { gameId, roundId, prompt, sessionId }
  ): Promise<OptionResult> => {
    const openai = makeOpenAIClient();
    // Check if the prompt is offensive.
    const modResponse = await openai.moderations.create({
      input: prompt,
    });
    const modResult = modResponse.results[0];
    if (modResult.flagged) {
      return {
        success: false,
        retry: false,
        reason: `Your prompt was flagged: ${flaggedCategories(modResult).join(
          ", "
        )}`,
      } as const;
    }
    const status = (await ctx.runMutation(internal.round.addOption, {
      sessionId,
      gameId,
      roundId,
      prompt,
    })) as OptionResult; // Casting to avoid circular reference.
    return status;
  },
});

const makeOpenAIClient = () => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Add your OPENAI_API_KEY as an env variable in the " +
        "[dashboard](https://dasboard.convex.dev)"
    );
  }
  return new OpenAI({ apiKey });
};

const flaggedCategories = (
  modResult: OpenAI.Moderation
): string[] => {
  return Object.entries(modResult.categories)
    .filter(([, flagged]) => flagged)
    .map(([category]) => category);
};

export const createImage = internalAction({
  args: { prompt: v.string(), submissionId: v.id("submissions") },
  handler: async (ctx, { prompt, submissionId }) => {
    const start = Date.now();
    const elapsedMs = () => Date.now() - start;
    const openai = makeOpenAIClient();

    const fail = (reason: string): Promise<never> =>
      ctx
        .runMutation(internal.submissions.update, {
          submissionId,
          result: {
            status: "failed",
            elapsedMs: elapsedMs(),
            reason,
          },
        })
        .then(() => {
          throw new Error(reason);
        });

    await ctx.runMutation(internal.submissions.update, {
      submissionId,
      result: {
        status: "generating",
        details: "Moderating prompt...",
      },
    });
    // Check if the prompt is offensive.
    const modResponse = await openai.moderations.create({
      input: prompt,
    });
    const modResult = modResponse.results[0];
    if (modResult.flagged) {
      await fail(
        `Your prompt was flagged: ${flaggedCategories(modResult).join(", ")}`
      );
    }

    await ctx.runMutation(internal.submissions.update, {
      submissionId,
      result: {
        status: "generating",
        details: "Generating image...",
      },
    });
    // Query OpenAI for the image. It comes back as base64.
    const openaiResponse = await openai.images.generate({
      model: "gpt-image-2.6-flare",
      prompt,
      size: "1024x1024",
      quality: "low",
      output_format: "jpeg",
    });
    const image = openaiResponse.data?.[0]?.b64_json;
    if (!image) return await fail("No image returned from OpenAI");

    await ctx.runMutation(internal.submissions.update, {
      submissionId,
      result: {
        status: "generating",
        details: "Storing image...",
      },
    });
    // Store it in Convex storage
    const storageId = await ctx.storage.store(
      new Blob([Buffer.from(image, "base64")], { type: "image/jpeg" })
    );

    // Write storageId as the body of the message to the Convex database.
    await ctx.runMutation(internal.submissions.update, {
      submissionId,
      result: {
        status: "saved",
        imageStorageId: storageId,
        elapsedMs: elapsedMs(),
      },
    });
  },
});
