/** What hera declares about itself. `pragma lint` reads this file as text and never runs it. */
import { defineArchetype, defineEstate, defineService } from "@sibylline-labs/pragma";

export const Library = defineArchetype("Library", {
  summary: "A shared runtime library: no deployable, no domain object and no vendor of its own.",
  graph: { owns: "none", vendors: "none" },
});

export const Hera = defineService("hera", { archetype: Library });

export default defineEstate({ name: "hera" });
