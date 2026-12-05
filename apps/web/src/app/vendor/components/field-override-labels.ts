import type { IntegrationEditField } from '@aeci/shared';

import { contestFieldLabel, editFieldLabel } from './vendor-contest-labels';

/**
 * A lockable field (AECI-1237), as the portal and the admin panel name it. Integration
 * fields reuse the portal's edit labels, so both sides name a field the same way.
 * Unknown names render as-is.
 */
export function fieldOverrideLabel(field: string): string {
  switch (field) {
    case 'website':
      return $localize`:@@fieldOverride.field.website:Website`;
    case 'headquarters':
      return $localize`:@@fieldOverride.field.headquarters:Headquarters`;
    case 'founded_year':
      return $localize`:@@fieldOverride.field.foundedYear:Founded year`;
    // `public_private` is the name on rows recorded before AECI-1310.
    case 'public_private':
    case 'ownership_type':
      return $localize`:@@fieldOverride.field.ownership:Ownership`;
    case 'company_size':
      return $localize`:@@fieldOverride.field.companySize:Company size`;
    case 'funding_stage':
      return $localize`:@@fieldOverride.field.fundingStage:Funding stage`;
    case 'parent_company':
      return $localize`:@@fieldOverride.field.parentCompany:Parent company`;
    case 'contact_email':
      return $localize`:@@fieldOverride.field.contactEmail:Contact email`;
    case 'phone_number':
      return $localize`:@@fieldOverride.field.phoneNumber:Phone number`;
    case 'linkedin_url':
      return $localize`:@@fieldOverride.field.linkedin:LinkedIn`;
    case 'x_url':
      return $localize`:@@fieldOverride.field.x:X (Twitter)`;
    case 'facebook_url':
      return $localize`:@@fieldOverride.field.facebook:Facebook`;
    case 'instagram_url':
      return $localize`:@@fieldOverride.field.instagram:Instagram`;
    case 'youtube_url':
      return $localize`:@@fieldOverride.field.youtube:YouTube`;
    case 'crunchbase_url':
      return $localize`:@@fieldOverride.field.crunchbase:Crunchbase`;
    case 'wiki_url':
      return $localize`:@@fieldOverride.field.wiki:Wikipedia`;
    case 'github_org':
      return $localize`:@@fieldOverride.field.github:GitHub organization`;
    case 'tool_integrations_url':
      return $localize`:@@fieldOverride.field.toolIntegrations:Integrations page`;
    case 'api_docs_url':
      return $localize`:@@fieldOverride.field.apiDocs:API documentation`;
    // AECI-2198: hideable on a product, never lockable.
    case 'summary':
      return $localize`:@@fieldOverride.field.summary:Summary`;
    // AECI-1628: an admin logo overwrite on a vendor-held record is recorded as a correction.
    case 'logo_url':
      return $localize`:@@fieldOverride.field.logo:Logo`;
    // AECI-1382: the four taxonomy facets, under their vendor wire keys.
    case 'category_slugs':
      return $localize`:@@fieldOverride.field.categories:Categories`;
    case 'audience_slugs':
      return $localize`:@@fieldOverride.field.audiences:Audiences`;
    case 'phase_slugs':
      return $localize`:@@fieldOverride.field.phases:Phases`;
    case 'trade_slugs':
      return $localize`:@@fieldOverride.field.trades:Trades`;
    // AECI-2353: the data list, under its vendor wire key. The portal's tab names it so.
    case 'data_object_slugs':
      return $localize`:@@fieldOverride.field.dataObjects:Data it holds`;
    case 'name':
    case 'mechanism_kind':
    case 'mechanism_name':
    case 'direction':
    case 'description':
    case 'listing_url':
    case 'docs_url':
    case 'pricing_model':
    case 'maturity':
    case 'pricing_url':
      return editFieldLabel(field as IntegrationEditField);
    // AECI-1628: a contest-only field an AECi accept can record as a correction.
    case 'mechanism_url':
      return contestFieldLabel('mechanism_url');
    default:
      return field;
  }
}
