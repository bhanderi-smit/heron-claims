export type UserRole = 'HANDLER' | 'ADJUSTER' | 'ADMIN';
export type CoverType = 'HOME' | 'CONTENTS' | 'LANDLORD';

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

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: Array<{ path: string; message: string }>;
  };
}
