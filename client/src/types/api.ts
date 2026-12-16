export type UserRole = 'HANDLER' | 'ADJUSTER' | 'ADMIN';
export type CoverType = 'HOME' | 'CONTENTS' | 'LANDLORD';
export type ClaimStatus =
  | 'REPORTED'
  | 'IN_ASSESSMENT'
  | 'INFORMATION_REQUESTED'
  | 'DENIED'
  | 'APPROVED'
  | 'PARTLY_PAID'
  | 'SETTLED';
export type ClaimPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type ExtractionStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
export type TypeOfLoss =
  | 'WATER_DAMAGE'
  | 'FIRE'
  | 'THEFT'
  | 'STORM'
  | 'ACCIDENTAL_DAMAGE'
  | 'OTHER';
export type ApproverGroupType = 'ALL_ADJUSTERS' | 'ALL_ADMINS' | 'NAMED_USERS';
export type ExtractedFieldSource = 'LABELLED' | 'UNLABELLED' | 'INFERRED' | 'FALLBACK' | 'MISSING';

export interface UserDto {
  id: string;
  organisationId: string;
  email: string;
  fullName: string;
  role: UserRole;
  timezone: string;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface OrganisationDto {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  acknowledgementBusinessDays: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PolicyDto {
  id: string;
  organisationId: string;
  policyNumber: string;
  policyholderName: string;
  policyholderDob: string | null;
  policyholderDobMasked: string;
  coverType: CoverType;
  excessAmount: string;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LoginResponse {
  token: string;
  expiresIn: string;
  user: UserDto;
  organisation: OrganisationDto;
}

export interface MeResponse {
  user: UserDto;
  organisation: OrganisationDto;
}

export interface PaginatedPoliciesResponse {
  data: PolicyDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ExtractedFieldResult<T> {
  value: T | null;
  confidence: number;
  source: ExtractedFieldSource;
}

export interface ExtractedFieldsJson {
  policyNumber: ExtractedFieldResult<string>;
  policyholderName: ExtractedFieldResult<string>;
  dateOfIncident: ExtractedFieldResult<string>;
  typeOfLoss: ExtractedFieldResult<TypeOfLoss>;
  amountClaimed: ExtractedFieldResult<string>;
  description: ExtractedFieldResult<string>;
  warnings: string[];
  meta: {
    pageCount: number;
    extractorVersion: string;
  };
}

export interface ClaimAuditEntryDto {
  id: string;
  action: string;
  actorType: 'USER' | 'API_KEY' | 'SYSTEM';
  actorUserId: string | null;
  actorApiKeyId: string | null;
  actorUserName: string | null;
  changes: Record<string, unknown>;
  createdAt: string;
}

export interface ClaimSummaryDto {
  id: string;
  organisationId: string;
  claimReference: string;
  externalReference: string | null;
  policyId: string | null;
  policy: PolicyDto | null;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  receivedAt: string;
  acknowledgementDeadlineAt: string;
  isOverdue: boolean;
  acknowledgedAt: string | null;
  acknowledgedByUserId: string | null;
  sourcePdfFilename: string;
  sourcePdfSizeBytes: number;
  extractionStatus: ExtractionStatus;
  extractionError: string | null;
  extractedFields: ExtractedFieldsJson | null;
  policyNumberValue: string | null;
  policyholderNameValue: string | null;
  incidentDate: string | null;
  typeOfLoss: TypeOfLoss | null;
  amountClaimed: string | null;
  description: string | null;
  matchedRuleId: string | null;
  matchedRuleNameSnapshot: string | null;
  requiredApprovalsCount: number;
  approverGroupType: ApproverGroupType | null;
  assessmentCycle: number;
  settlementAmount: string | null;
  excessSnapshot: string | null;
  amountPayable: string | null;
  totalPaid: string;
  approvedAt: string | null;
  deniedReason: string | null;
  deniedByUserId: string | null;
  settledAt: string | null;
  version: number;
  createdByType: 'USER' | 'API_KEY';
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimDetailDto extends ClaimSummaryDto {
  extractedText: string | null;
  history: ClaimAuditEntryDto[];
  approvals: unknown[];
  payments: unknown[];
  comments: unknown[];
  activeViewers: unknown[];
}

export interface PaginatedClaimsResponse {
  data: ClaimSummaryDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  currentClaim?: ClaimDetailDto;
}
