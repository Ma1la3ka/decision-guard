import api, { route } from '@forge/api';

export { handler } from './resolvers';

// Spike 1: fires when someone comments on a Jira issue
export const onComment = async (event, context) => {
  console.log('COMMENT EVENT:', JSON.stringify(event, null, 2));
};

// Spike 2: fires when a Confluence page is created or updated
export const onPage = async (event, context) => {
  const id = event.content.id;
  const res = await api.asApp().requestConfluence(
    route`/wiki/api/v2/pages/${id}?body-format=atlas_doc_format`
  );
  const data = await res.json();
  console.log('PAGE TITLE:', data.title);
  console.log('PAGE BODY:', data.body?.atlas_doc_format?.value);
};