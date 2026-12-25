/** Popular connectors, shipped with the app: there before anything has loaded, or without a connection. */
import popular from '@/assets/popular-connectors.json';

export interface PublicConnector {
  name: string;
  description: string;
  icon: string;
}

export const POPULAR: PublicConnector[] = popular;
