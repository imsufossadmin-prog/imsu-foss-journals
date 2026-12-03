"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";

export async function logout() {
  try {
    await auth.api.signOut({
      headers: await headers(),
    });
  } catch {
    // Redirect to login even if the session was already expired or missing.
  }

  redirect("/login");
}
