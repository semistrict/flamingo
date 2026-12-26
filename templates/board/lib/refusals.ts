import { toFlamingoError } from "flamingo/react";

const CODE = /^(Error: )?[a-z_]+: /;

/** What a failure says to a person. BOARD's refusals read "code: what is wrong", for programs to tell apart. */
export const messageOf = (error: unknown) => toFlamingoError(error).message.replace(CODE, "");

/** Run `write`, whose refusals then come without their code. */
export async function withoutCode(write: () => unknown): Promise<void> {
  try {
    await write();
  } catch (error) {
    throw CODE.test(toFlamingoError(error).message) ? new Error(messageOf(error)) : error;
  }
}
