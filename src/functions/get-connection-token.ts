export const getConnectionToken = (name: string): string =>
  `MultiMongooseConnection:${name}`;
