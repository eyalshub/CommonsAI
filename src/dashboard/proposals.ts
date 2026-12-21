import { randomUUID } from "node:crypto";
import type { FileStamp, ProposedSpace, SpaceCheck } from "../spaces.ts";

export type Proposal = { spaceId: string; path: string; text: string; expect: FileStamp | null; check: SpaceCheck };

/** The most proposals kept; the oldest goes first. */
export const PROPOSALS_MAX = 50;

/** The changes `propose_space_change` has made and the user has not yet approved: in memory only (a serve restart drops them), never written to disk by this class. */
export class ProposalStore {
  private readonly items = new Map<string, Proposal>();

  add(p: Proposal): string {
    const id = `prop_${randomUUID()}`; // not guessable: the id is the only way to read one
    this.items.set(id, p);
    if (this.items.size > PROPOSALS_MAX) this.items.delete(this.items.keys().next().value!);
    return id;
  }

  get(id: string): Proposal | undefined {
    return this.items.get(id);
  }
}

export const proposals = new ProposalStore();

export type NewSpaceProposal = { id: string; files: ProposedSpace; check: SpaceCheck };

/** The new spaces `propose_new_space` has made and the user has not yet approved: in memory only, capped like the others. */
export class NewSpaceStore {
  private readonly items = new Map<string, NewSpaceProposal>();

  add(p: NewSpaceProposal): string {
    const id = `prop_${randomUUID()}`;
    this.items.set(id, p);
    if (this.items.size > PROPOSALS_MAX) this.items.delete(this.items.keys().next().value!);
    return id;
  }

  get(id: string): NewSpaceProposal | undefined {
    return this.items.get(id);
  }
}

export const newSpaceProposals = new NewSpaceStore();
