-- 0009: allow a borrowing limit of up to 100x savings (was 10x). Only the validation range changes.
-- Same function as 0007 with the limit's upper bound raised from 10 to 100.

create or replace function public.validate_policy(v jsonb) returns void language plpgsql immutable as $$
declare k text;
begin
  foreach k in array array['org_name','share_value','min_contribution','max_contribution','cycle_months','loan_rate_pct','loan_multiplier',
                           'loan_term_months','grace_days','penalty_rate_pct','payout_pct','dual_control_threshold','digital_methods','require_digital_ref'] loop
    if not v ? k then raise exception 'Policy is missing "%".', k; end if;
  end loop;
  if (v->>'min_contribution')::bigint <= 0 or (v->>'min_contribution')::bigint > (v->>'max_contribution')::bigint then raise exception 'Minimum contribution must be positive and not above the maximum.'; end if;
  if (v->>'share_value')::bigint <= 0 then raise exception 'Share value must be positive.'; end if;
  if (v->>'cycle_months')::int not between 1 and 60 then raise exception 'Cycle length must be 1-60 months.'; end if;
  if (v->>'loan_rate_pct')::numeric not between 0 and 20 then raise exception 'Loan interest must be 0-20%% per month.'; end if;
  if v ? 'loan_interest_method' and (v->>'loan_interest_method') not in ('flat','declining') then raise exception 'Interest method must be flat or declining.'; end if;
  if (v->>'loan_multiplier')::numeric not between 0.5 and 100 then raise exception 'Borrowing limit must be 0.5-100x savings.'; end if;
  if (v->>'loan_term_months')::int not between 1 and 60 then raise exception 'Loan term must be 1-60 months.'; end if;
  if (v->>'grace_days')::int not between 0 and 60 then raise exception 'Grace period must be 0-60 days.'; end if;
  if (v->>'penalty_rate_pct')::numeric < 0 then raise exception 'Penalty cannot be negative.'; end if;
  if (v->>'payout_pct')::numeric not between 0 and 100 then raise exception 'Share-out must be 0-100%% of net income.'; end if;
  if jsonb_typeof(v->'digital_methods') <> 'array' or jsonb_array_length(v->'digital_methods') = 0 then raise exception 'Add at least one digital channel.'; end if;
end $$;

notify pgrst, 'reload schema';
