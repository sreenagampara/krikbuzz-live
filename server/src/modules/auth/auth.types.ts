export type AuthRole = 'fan' | 'admin';

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: AuthRole;
};

export type AuthResponse = {
  token: string;
  user: AuthUser;
};
