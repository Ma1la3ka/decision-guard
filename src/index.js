export { handler } from './resolvers';

export const onComment = async (event, context) => {
  console.log('COMMENT EVENT:', JSON.stringify(event, null, 2));
};