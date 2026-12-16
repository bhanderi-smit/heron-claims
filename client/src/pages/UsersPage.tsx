import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import { getSupportedTimezones } from '../lib/timezones';
import type { UserDto, UserRole } from '../types/api';

const createUserFormSchema = z.object({
  fullName: z.string().trim().min(1, 'Full name is required').max(150),
  email: z.string().trim().email('Valid email is required').max(255),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  role: z.enum(['HANDLER', 'ADJUSTER', 'ADMIN']),
  timezone: z.string().trim().min(1, 'Timezone is required'),
});

type CreateUserFormValues = z.infer<typeof createUserFormSchema>;

const editUserFormSchema = z.object({
  fullName: z.string().trim().min(1, 'Full name is required').max(150),
  role: z.enum(['HANDLER', 'ADJUSTER', 'ADMIN']),
  timezone: z.string().trim().min(1, 'Timezone is required'),
  isActive: z.boolean(),
  password: z
    .string()
    .max(128)
    .refine((v) => v === '' || v.length >= 8, 'New password must be at least 8 characters'),
});

type EditUserFormValues = z.infer<typeof editUserFormSchema>;

const ROLE_BADGE: Record<UserRole, string> = {
  ADMIN: 'bg-indigo-100 text-indigo-800',
  ADJUSTER: 'bg-amber-100 text-amber-800',
  HANDLER: 'bg-emerald-100 text-emerald-800',
};

export function UsersPage() {
  const { user: currentUser, organisation } = useAuth();
  const queryClient = useQueryClient();
  const timezones = useMemo(() => getSupportedTimezones(), []);

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('');
  const [showCreate, setShowCreate] = useState(false);
  const [editingUser, setEditingUser] = useState<UserDto | null>(null);

  const queryParams = new URLSearchParams();
  if (search.trim()) queryParams.set('q', search.trim());
  if (roleFilter) queryParams.set('role', roleFilter);

  const { data, isLoading, error } = useQuery({
    queryKey: ['users', search.trim(), roleFilter],
    queryFn: () =>
      apiFetch<{ data: UserDto[] }>(
        `/api/v1/users${queryParams.toString() ? `?${queryParams.toString()}` : ''}`,
      ),
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Users</h1>
          <p className="mt-1 text-sm text-slate-600">
            Manage Handlers, Adjusters, and Admins for {organisation?.name ?? 'your organisation'}.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCreate(true)}
          className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800"
        >
          Add User
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name or email…"
          aria-label="Search users"
          className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
        />
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          aria-label="Filter by role"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
        >
          <option value="">All roles</option>
          <option value="HANDLER">Handler</option>
          <option value="ADJUSTER">Adjuster</option>
          <option value="ADMIN">Admin</option>
        </select>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Failed to load users.'}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wider text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Email</th>
                <th className="px-4 py-3">Role</th>
                <th className="px-4 py-3">Timezone</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Loading users…
                  </td>
                </tr>
              )}
              {!isLoading && data?.data.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    No users match your filters.
                  </td>
                </tr>
              )}
              {data?.data.map((u) => (
                <tr key={u.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3 font-medium text-slate-900">
                    {u.fullName}
                    {u.id === currentUser?.id && (
                      <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                        You
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-600">{u.email}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${ROLE_BADGE[u.role]}`}
                    >
                      {u.role}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-600">{u.timezone}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        u.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {u.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setEditingUser(u)}
                      className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showCreate && (
        <CreateUserModal
          defaultTimezone={organisation?.timezone ?? 'Europe/London'}
          timezones={timezones}
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            void queryClient.invalidateQueries({ queryKey: ['users'] });
          }}
        />
      )}

      {editingUser && (
        <EditUserModal
          user={editingUser}
          isSelf={editingUser.id === currentUser?.id}
          timezones={timezones}
          onClose={() => setEditingUser(null)}
          onUpdated={() => {
            setEditingUser(null);
            void queryClient.invalidateQueries({ queryKey: ['users'] });
          }}
        />
      )}
    </div>
  );
}

function CreateUserModal({
  defaultTimezone,
  timezones,
  onClose,
  onCreated,
}: {
  defaultTimezone: string;
  timezones: string[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CreateUserFormValues>({
    resolver: zodResolver(createUserFormSchema),
    defaultValues: {
      fullName: '',
      email: '',
      password: '',
      role: 'HANDLER',
      timezone: defaultTimezone,
    },
  });

  const mutation = useMutation({
    mutationFn: (values: CreateUserFormValues) =>
      apiFetch<{ user: UserDto }>('/api/v1/users', {
        method: 'POST',
        body: values,
      }),
    onSuccess: () => onCreated(),
    onError: (err) => {
      setServerError(err instanceof ApiError ? err.message : 'Failed to create user.');
    },
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" role="dialog" aria-label="Create User">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold text-slate-900">Add User</h2>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        {serverError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {serverError}
          </div>
        )}

        <form
          onSubmit={(e) =>
            void handleSubmit((values) => {
              setServerError(null);
              mutation.mutate(values);
            })(e)
          }
          className="space-y-4"
          noValidate
        >
          <div>
            <label htmlFor="create-user-name" className="block text-sm font-medium text-slate-700">
              Full Name
            </label>
            <input
              id="create-user-name"
              type="text"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('fullName')}
            />
            {errors.fullName && <p className="mt-1 text-xs text-red-600">{errors.fullName.message}</p>}
          </div>

          <div>
            <label htmlFor="create-user-email" className="block text-sm font-medium text-slate-700">
              Email
            </label>
            <input
              id="create-user-email"
              type="email"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('email')}
            />
            {errors.email && <p className="mt-1 text-xs text-red-600">{errors.email.message}</p>}
          </div>

          <div>
            <label htmlFor="create-user-password" className="block text-sm font-medium text-slate-700">
              Temporary Password
            </label>
            <input
              id="create-user-password"
              type="password"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('password')}
            />
            {errors.password && <p className="mt-1 text-xs text-red-600">{errors.password.message}</p>}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="create-user-role" className="block text-sm font-medium text-slate-700">
                Role
              </label>
              <select
                id="create-user-role"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('role')}
              >
                <option value="HANDLER">Handler</option>
                <option value="ADJUSTER">Adjuster</option>
                <option value="ADMIN">Admin</option>
              </select>
            </div>

            <div>
              <label htmlFor="create-user-tz" className="block text-sm font-medium text-slate-700">
                Timezone
              </label>
              <select
                id="create-user-tz"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('timezone')}
              >
                {timezones.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {mutation.isPending ? 'Creating…' : 'Create User'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function EditUserModal({
  user,
  isSelf,
  timezones,
  onClose,
  onUpdated,
}: {
  user: UserDto;
  isSelf: boolean;
  timezones: string[];
  onClose: () => void;
  onUpdated: () => void;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<EditUserFormValues>({
    resolver: zodResolver(editUserFormSchema),
    defaultValues: {
      fullName: user.fullName,
      role: user.role,
      timezone: user.timezone,
      isActive: user.isActive,
      password: '',
    },
  });

  const mutation = useMutation({
    mutationFn: (values: EditUserFormValues) => {
      const payload: Record<string, unknown> = {
        fullName: values.fullName,
        role: values.role,
        timezone: values.timezone,
        isActive: values.isActive,
      };
      if (values.password.trim().length > 0) {
        payload.password = values.password;
      }
      return apiFetch<{ user: UserDto }>(`/api/v1/users/${user.id}`, {
        method: 'PATCH',
        body: payload,
      });
    },
    onSuccess: () => onUpdated(),
    onError: (err) => {
      setServerError(err instanceof ApiError ? err.message : 'Failed to update user.');
    },
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" role="dialog" aria-label="Edit User">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Edit User</h2>
            <p className="text-xs text-slate-500">{user.email}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        {serverError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {serverError}
          </div>
        )}

        <form
          onSubmit={(e) =>
            void handleSubmit((values) => {
              setServerError(null);
              mutation.mutate(values);
            })(e)
          }
          className="space-y-4"
          noValidate
        >
          <div>
            <label htmlFor="edit-user-name" className="block text-sm font-medium text-slate-700">
              Full Name
            </label>
            <input
              id="edit-user-name"
              type="text"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('fullName')}
            />
            {errors.fullName && <p className="mt-1 text-xs text-red-600">{errors.fullName.message}</p>}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="edit-user-role" className="block text-sm font-medium text-slate-700">
                Role
              </label>
              <select
                id="edit-user-role"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('role')}
              >
                <option value="HANDLER">Handler</option>
                <option value="ADJUSTER">Adjuster</option>
                <option value="ADMIN">Admin</option>
              </select>
            </div>

            <div>
              <label htmlFor="edit-user-tz" className="block text-sm font-medium text-slate-700">
                Timezone
              </label>
              <select
                id="edit-user-tz"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('timezone')}
              >
                {timezones.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              disabled={isSelf}
              className="h-4 w-4 rounded border-slate-300"
              {...register('isActive')}
            />
            <span>Active account {isSelf ? '(cannot deactivate yourself)' : ''}</span>
          </label>

          <div>
            <label htmlFor="edit-user-password" className="block text-sm font-medium text-slate-700">
              Reset Password (optional)
            </label>
            <input
              id="edit-user-password"
              type="password"
              placeholder="Leave blank to keep existing password"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('password')}
            />
            {errors.password && <p className="mt-1 text-xs text-red-600">{errors.password.message}</p>}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {mutation.isPending ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
