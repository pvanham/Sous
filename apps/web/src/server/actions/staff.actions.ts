"use server";

import { auth, clerkClient } from "@clerk/nextjs/server";
import {
  staffWithInviteSchema,
  staffUpdateSchema,
  importStaffSchema,
  staffListParamsSchema,
  updateStaffAccountAccessSchema,
  isStaffAccountRole,
} from "@/lib/validations/staff.schema";
import { splitName, StaffService } from "@/server/services/staff.service";
import { OrganizationMemberService } from "@/server/services/organization-member.service";
import { KitchenConfigService } from "@/server/services/kitchen-config.service";
import { ShiftService } from "@/server/services/shift.service";
import { TimeOffRequestService } from "@/server/services/time-off-request.service";
import { StaffAvailabilityService } from "@/server/services/staff-availability.service";
import { ExchangeShiftService } from "@/server/services/exchange-shift.service";
import { SkillChangeRequestService } from "@/server/services/skill-change-request.service";
import { getLocationContext } from "@/lib/auth/get-location-context";
import { denyUnlessRole, FLOOR_ROLES } from "@/lib/auth/guards";
import { revokePendingStaffInvitations } from "@/lib/clerk/revoke-staff-invitation";
import { inviteStaffToApp } from "@/server/actions/invitation.actions";
import type { ActionResponse } from "@/lib/safe-action";
import type {
  StaffDTO,
  ImportResult,
  ImportRowError,
  PaginatedStaffResult,
} from "@/types/staff";

/**
 * Get a single staff member by ID.
 * @param staffId - Staff document ID
 * @returns ActionResponse containing StaffDTO or null if not found
 */
export async function getStaffById(
  staffId: string
): Promise<ActionResponse<StaffDTO | null>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    if (!staffId || typeof staffId !== "string") {
      return { success: false, error: "Invalid staff ID" };
    }

    // 2. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);

    // 3. Service call. A linked row is refreshed from Clerk here, and
    //    only here — list and schedule reads stay on the Mongo copy.
    let staff = await StaffService.getById(ctx.orgId, ctx.locationId, staffId);
    if (staff?.clerkUserId) {
      try {
        await StaffService.mirrorAccountFromClerk(staff.clerkUserId);
        staff = await StaffService.getById(ctx.orgId, ctx.locationId, staffId);
      } catch (mirrorError) {
        console.error("getStaffById account mirror failed:", mirrorError);
      }
    }

    // 4. Return response
    return { success: true, data: staff };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to get staff member";
    return { success: false, error: message };
  }
}

/**
 * List all staff for the current user's location (includes both active and inactive).
 * @returns ActionResponse containing array of StaffDTO
 */
export async function listStaff(): Promise<ActionResponse<StaffDTO[]>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);

    // 3. Service call
    const staff = await StaffService.list(ctx.orgId, ctx.locationId);

    // 4. Return response
    return { success: true, data: staff };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to list staff";
    return { success: false, error: message };
  }
}

/**
 * List staff with pagination, sorting by last name, and search.
 * @param input - Pagination and filter parameters
 * @returns ActionResponse containing PaginatedStaffResult
 */
export async function listStaffPaginated(
  input: unknown
): Promise<ActionResponse<PaginatedStaffResult>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Zod validation
    const parseResult = staffListParamsSchema.safeParse(input);
    if (!parseResult.success) {
      const errorMessage = parseResult.error.issues
        .map((e) => `${e.path.join(".")}: ${e.message}`)
        .join(", ");
      return { success: false, error: errorMessage };
    }
    const params = parseResult.data;

    // 3. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);

    // 4. Service call
    const result = await StaffService.listPaginated(
      ctx.orgId,
      ctx.locationId,
      params
    );

    // 5. Return response
    return { success: true, data: result };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to list staff";
    return { success: false, error: message };
  }
}

/**
 * Import staff from CSV data.
 * Validates roles/stations against KitchenConfig.
 * @param input - Array of staff data from CSV
 * @returns ActionResponse with import counts and errors
 */
export async function importStaffFromCSV(
  input: unknown
): Promise<ActionResponse<ImportResult>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Zod validation
    const parseResult = importStaffSchema.safeParse(input);
    if (!parseResult.success) {
      const errorMessage = parseResult.error.issues
        .map((e) => `${e.path.join(".")}: ${e.message}`)
        .join(", ");
      return { success: false, error: errorMessage };
    }
    const staffData = parseResult.data;

    if (staffData.length === 0) {
      return { success: false, error: "No valid staff data to import" };
    }

    // 3. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);
    const denied = denyUnlessRole(ctx, FLOOR_ROLES);
    if (denied) return denied;

    // 4. Fetch KitchenConfig to validate roles/stations
    const config = await KitchenConfigService.getByLocation(
      ctx.orgId,
      ctx.locationId
    );
    if (!config) {
      return {
        success: false,
        error:
          "Kitchen configuration not found. Please configure your kitchen first.",
      };
    }

    const validRoles = new Set(config.roles);
    const validStations = new Set(config.stations);

    // 5. Validate each staff member against config with detailed error tracking
    const errors: ImportRowError[] = [];
    const validStaff = staffData.filter((staff, index) => {
      const invalidRoles = staff.roles.filter((r) => !validRoles.has(r));
      const invalidStations = staff.skills
        .map((s) => s.station)
        .filter((st) => !validStations.has(st));

      if (invalidRoles.length > 0) {
        errors.push({
          row: index + 1,
          email: staff.email,
          reason: `Invalid role(s): ${invalidRoles.join(", ")}. Valid roles are: ${config.roles.join(", ")}`,
        });
        return false;
      }

      if (invalidStations.length > 0) {
        errors.push({
          row: index + 1,
          email: staff.email,
          reason: `Invalid station(s): ${invalidStations.join(", ")}. Valid stations are: ${config.stations.join(", ")}`,
        });
        return false;
      }

      return true;
    });

    const skipped = errors.length;

    if (validStaff.length === 0) {
      // Return success: false but with detailed error info
      return {
        success: false,
        error: `No valid staff to import. ${skipped} row(s) had validation errors.`,
      };
    }

    // 6. Service call - bulk upsert
    const result = await StaffService.bulkUpsert(
      ctx.orgId,
      ctx.locationId,
      validStaff
    );

    // 7. Return response with detailed error information
    return {
      success: true,
      data: {
        ...result,
        skipped,
        errors,
      },
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to import staff";
    return { success: false, error: message };
  }
}

/**
 * Create a new staff member, optionally sending an app invitation.
 * @param input - Staff data (may include sendInvite flag)
 * @returns ActionResponse containing created StaffDTO
 */
export async function createStaff(
  input: unknown
): Promise<ActionResponse<StaffDTO>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Zod validation (accepts optional sendInvite, falls back to base schema)
    const parseResult = staffWithInviteSchema.safeParse(input);
    if (!parseResult.success) {
      const errorMessage = parseResult.error.issues
        .map((e) => `${e.path.join(".")}: ${e.message}`)
        .join(", ");
      return { success: false, error: errorMessage };
    }
    const { sendInvite, ...staffData } = parseResult.data;

    // 3. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);
    const denied = denyUnlessRole(ctx, FLOOR_ROLES);
    if (denied) return denied;

    // 4. Validate roles/stations against KitchenConfig
    const config = await KitchenConfigService.getByLocation(
      ctx.orgId,
      ctx.locationId
    );
    if (!config) {
      return {
        success: false,
        error:
          "Kitchen configuration not found. Please configure your kitchen first.",
      };
    }

    const validRoles = new Set(config.roles);
    const validStations = new Set(config.stations);

    const invalidRoles = staffData.roles.filter((r) => !validRoles.has(r));
    if (invalidRoles.length > 0) {
      return {
        success: false,
        error: `Invalid roles: ${invalidRoles.join(", ")}. Valid roles are: ${config.roles.join(", ")}`,
      };
    }

    const invalidStations = staffData.skills
      .map((s) => s.station)
      .filter((st) => !validStations.has(st));
    if (invalidStations.length > 0) {
      return {
        success: false,
        error: `Invalid stations: ${invalidStations.join(", ")}. Valid stations are: ${config.stations.join(", ")}`,
      };
    }

    // 5. Service call
    const staff = await StaffService.create(
      ctx.orgId,
      ctx.locationId,
      staffData
    );

    // 6. Send invitation if requested (best-effort; don't fail creation)
    if (sendInvite) {
      const inviteResult = await inviteStaffToApp({ staffId: staff.id });
      if (!inviteResult.success) {
        console.error("Staff created but invitation failed:", inviteResult.error);
      }
    }

    // 7. Re-fetch to get up-to-date invitationStatus
    const updated = sendInvite
      ? await StaffService.getById(ctx.orgId, ctx.locationId, staff.id)
      : null;

    return { success: true, data: updated ?? staff };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to create staff";
    if (message.includes("duplicate key") || message.includes("E11000")) {
      return {
        success: false,
        error: "A staff member with this email already exists",
      };
    }
    return { success: false, error: message };
  }
}

/**
 * Update an existing staff member.
 * @param staffId - Staff document ID
 * @param input - Partial staff data to update
 * @returns ActionResponse containing updated StaffDTO
 */
export async function updateStaff(
  staffId: string,
  input: unknown
): Promise<ActionResponse<StaffDTO>> {
  let inviteRevoked = false;
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Zod validation
    const parseResult = staffUpdateSchema.safeParse(input);
    if (!parseResult.success) {
      const errorMessage = parseResult.error.issues
        .map((e) => `${e.path.join(".")}: ${e.message}`)
        .join(", ");
      return { success: false, error: errorMessage };
    }
    const updateData = parseResult.data;

    // 3. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);
    const denied = denyUnlessRole(ctx, FLOOR_ROLES);
    if (denied) return denied;

    // 4. Validate roles/stations if provided
    if (updateData.roles || updateData.skills) {
      const config = await KitchenConfigService.getByLocation(
        ctx.orgId,
        ctx.locationId
      );
      if (!config) {
        return {
          success: false,
          error:
            "Kitchen configuration not found. Please configure your kitchen first.",
        };
      }

      if (updateData.roles) {
        const validRoles = new Set(config.roles);
        const invalidRoles = updateData.roles.filter((r) => !validRoles.has(r));
        if (invalidRoles.length > 0) {
          return {
            success: false,
            error: `Invalid roles: ${invalidRoles.join(", ")}`,
          };
        }
      }

      if (updateData.skills) {
        const validStations = new Set(config.stations);
        const invalidStations = updateData.skills
          .map((s) => s.station)
          .filter((st) => !validStations.has(st));
        if (invalidStations.length > 0) {
          return {
            success: false,
            error: `Invalid stations: ${invalidStations.join(", ")}`,
          };
        }
      }
    }

    // 5. A linked account owns name and email. Push a name change
    //    through Clerk and let the mirror write Mongo. Reject an email
    //    change. A pending invite's email change revokes that invite
    //    before the roster address is saved.
    const existing = await StaffService.getById(
      ctx.orgId,
      ctx.locationId,
      staffId,
    );
    if (!existing) {
      return { success: false, error: "Staff member not found" };
    }

    const nextEmail = updateData.email?.toLowerCase();
    const emailChanging =
      nextEmail !== undefined && nextEmail !== existing.email.toLowerCase();
    const normalizedName = updateData.name?.trim().replace(/\s+/g, " ");
    const nameChanging =
      normalizedName !== undefined &&
      normalizedName !== existing.name.trim().replace(/\s+/g, " ");

    if (existing.clerkUserId && emailChanging) {
      return {
        success: false,
        error:
          "This person changes their email from their account. The roster updates after they verify the new address.",
      };
    }

    if (existing.clerkUserId && nameChanging && normalizedName) {
      const { firstName, lastName } = splitName(normalizedName);
      try {
        const client = await clerkClient();
        await client.users.updateUser(existing.clerkUserId, {
          firstName,
          lastName,
        });
        await StaffService.mirrorAccountFromClerk(existing.clerkUserId);
      } catch (clerkError) {
        const message =
          clerkError instanceof Error
            ? clerkError.message
            : "Failed to update name";
        return { success: false, error: message };
      }
      delete updateData.name;
    }

    if (
      !existing.clerkUserId &&
      existing.invitationStatus === "pending" &&
      emailChanging
    ) {
      const handle = await StaffService.getInvitationHandle(
        ctx.orgId,
        ctx.locationId,
        staffId,
      );
      if (!handle) {
        return { success: false, error: "Staff member not found" };
      }
      try {
        await revokePendingStaffInvitations({
          staffId,
          email: existing.email,
          clerkInvitationId: handle.clerkInvitationId,
        });
      } catch (revokeError) {
        console.error("updateStaff: failed to revoke pending invite:", revokeError);
        return {
          success: false,
          error:
            "Couldn't cancel the pending invite, so the email was not changed. Try again.",
        };
      }
      inviteRevoked = true;
    }

    // 6. Service call. Name on a linked row was already mirrored.
    let staff: StaffDTO | null;
    if (Object.keys(updateData).length > 0) {
      staff = await StaffService.update(
        ctx.orgId,
        ctx.locationId,
        staffId,
        updateData,
      );
    } else {
      staff = await StaffService.getById(ctx.orgId, ctx.locationId, staffId);
    }

    if (!staff) {
      return { success: false, error: "Staff member not found" };
    }

    if (inviteRevoked) {
      const cleared = await StaffService.clearPendingInvitation(
        ctx.orgId,
        ctx.locationId,
        staffId,
      );
      if (cleared) staff = cleared;
    }

    // 7. Reconcile any open self-service skill requests the manager just
    // satisfied by editing skills directly (e.g. they added a station a
    // staff member had proposed, or removed one a staff member wanted
    // gone). Best-effort — never block the update on this.
    if (updateData.skills) {
      try {
        await SkillChangeRequestService.reconcileForStaffSkills(
          ctx.orgId,
          ctx.locationId,
          staffId,
          staff.skills.map((s) => s.station),
          userId
        );
      } catch (reconcileError) {
        console.error("updateStaff skill reconcile error:", reconcileError);
      }
    }

    // 8. Return response
    return { success: true, data: staff };
  } catch (error) {
    if (inviteRevoked) {
      try {
        const { userId } = await auth();
        if (userId) {
          const ctx = await getLocationContext(userId);
          await StaffService.clearPendingInvitation(
            ctx.orgId,
            ctx.locationId,
            staffId,
          );
        }
      } catch (clearError) {
        console.error(
          "updateStaff: invite revoked but status could not be cleared:",
          clearError,
        );
      }
    }
    const message =
      error instanceof Error ? error.message : "Failed to update staff";
    if (message.includes("duplicate key") || message.includes("E11000")) {
      return {
        success: false,
        error: "A staff member with this email already exists",
      };
    }
    return { success: false, error: message };
  }
}

/**
 * Set staff member active/inactive status.
 * @param staffId - Staff document ID
 * @param isActive - New active status
 * @returns ActionResponse containing updated StaffDTO
 */
export async function setStaffActive(
  staffId: string,
  isActive: boolean
): Promise<ActionResponse<StaffDTO>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);
    const denied = denyUnlessRole(ctx, FLOOR_ROLES);
    if (denied) return denied;

    // 3. Service call
    const staff = await StaffService.setActive(
      ctx.orgId,
      ctx.locationId,
      staffId,
      isActive
    );

    if (!staff) {
      return { success: false, error: "Staff member not found" };
    }

    // 4. Return response
    return { success: true, data: staff };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to update staff status";
    return { success: false, error: message };
  }
}

/**
 * Set whether a staff member's login is a staff or shift lead account.
 * Before the invite is accepted this only changes the staff row, which
 * linking reads. Once linked, the Clerk role and the OrganizationMember
 * role change with it. Owner and manager accounts are never changed here.
 * @param input - `{ staffId, accountAccess }`
 * @returns ActionResponse containing updated StaffDTO
 */
export async function updateStaffAccountAccess(
  input: unknown
): Promise<ActionResponse<StaffDTO>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Validate input
    const parsed = updateStaffAccountAccessSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues[0]?.message ?? "Invalid input",
      };
    }
    const { staffId, accountAccess } = parsed.data;

    // 3. Get context & enforce owner/manager access
    const ctx = await getLocationContext(userId);
    if (ctx.role !== "owner" && ctx.role !== "manager") {
      return {
        success: false,
        error: "Only owners and managers can change account access",
      };
    }

    // 4. Load the staff row within the caller's location
    const staff = await StaffService.getById(ctx.orgId, ctx.locationId, staffId);
    if (!staff) {
      return { success: false, error: "Staff member not found" };
    }

    // 5. A linked account changes role too, unless it is an owner or
    //    manager login, which this control must not demote.
    const membership = staff.clerkUserId
      ? await OrganizationMemberService.getByUserAndOrg(
          staff.clerkUserId,
          ctx.orgId
        )
      : null;
    if (membership && !isStaffAccountRole(membership.role)) {
      return {
        success: false,
        error: "This person signs in as an owner or manager",
      };
    }

    const updated = await StaffService.setAccountAccess(
      ctx.orgId,
      ctx.locationId,
      staffId,
      accountAccess
    );
    if (!updated) {
      return { success: false, error: "Staff member not found" };
    }

    if (membership && staff.clerkUserId && membership.role !== accountAccess) {
      const client = await clerkClient();
      await client.users.updateUserMetadata(staff.clerkUserId, {
        publicMetadata: { role: accountAccess },
      });
      await OrganizationMemberService.update(membership.id, {
        role: accountAccess,
      });
    }

    // 6. Return response
    return { success: true, data: updated };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to update account access";
    return { success: false, error: message };
  }
}

/**
 * Permanently delete a staff member and all their associated data.
 * @param staffId - Staff document ID
 * @returns ActionResponse with deletion status and count of deleted shifts
 */
export async function deleteStaff(
  staffId: string
): Promise<ActionResponse<{ deleted: boolean; shiftsDeleted: number }>> {
  try {
    // 1. Auth check
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    // 2. Get location context (handles DB connection)
    const ctx = await getLocationContext(userId);
    const denied = denyUnlessRole(ctx, FLOOR_ROLES);
    if (denied) return denied;

    // 3. Revoke a pending Clerk invitation before any local deletes.
    //    A failure leaves the staff record in place so a retry can
    //    still find the invite.
    const invitation = await StaffService.getInvitationHandle(
      ctx.orgId,
      ctx.locationId,
      staffId
    );
    if (invitation?.invitationStatus === "pending") {
      try {
        await revokePendingStaffInvitations({
          staffId,
          email: invitation.email,
          clerkInvitationId: invitation.clerkInvitationId,
        });
      } catch (revokeError) {
        console.error(
          "deleteStaff: failed to revoke Clerk invitation:",
          revokeError
        );
        return {
          success: false,
          error:
            "Couldn't revoke the pending app invitation. This staff member is still on the roster. Try again.",
        };
      }
    }

    // 4. Cascade-delete all staff-scoped data before removing the staff record.
    //    Run in parallel — none of these depend on each other.
    const [shiftsDeleted] = await Promise.all([
      ShiftService.deleteByStaffId(ctx.orgId, ctx.locationId, staffId),
      TimeOffRequestService.deleteByStaffId(ctx.orgId, ctx.locationId, staffId),
      StaffAvailabilityService.deleteByStaffId(ctx.orgId, ctx.locationId, staffId),
      ExchangeShiftService.deleteByStaffId(ctx.orgId, ctx.locationId, staffId),
      SkillChangeRequestService.deleteByStaffId(ctx.orgId, ctx.locationId, staffId),
    ]);

    // 5. Delete the staff member
    const deleted = await StaffService.delete(
      ctx.orgId,
      ctx.locationId,
      staffId
    );

    if (!deleted) {
      return { success: false, error: "Staff member not found" };
    }

    return { success: true, data: { deleted: true, shiftsDeleted } };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to delete staff member";
    return { success: false, error: message };
  }
}
