/**
 * Little Farm Stop, SJCA's store and the hub every wholesale order goes through:
 *   Farm → drops off on a set drop-off day, or SJCA collects it on a pickup day
 *   Buyer → picks up at the store, or SJCA delivers on a set delivery day
 */
export const DEPOT = {
  name: 'Little Farm Stop',
  street: '10301 North Rodney Parham Road',
  suite: 'STE C1',
  city: 'Little Rock',
  state: 'Arkansas',
  zip: '72227',
  country: 'United States',

  /** One-line address for SMS / compact display */
  get short() {
    return `${this.street}, ${this.suite}, ${this.city}, AR ${this.zip}`;
  },

  /** Full formatted address */
  get full() {
    return `${this.street}, ${this.suite}, ${this.city}, ${this.state} ${this.zip}, ${this.country}`;
  },
} as const;
