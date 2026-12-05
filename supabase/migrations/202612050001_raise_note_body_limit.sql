-- Raise notes.body upper bound from 500 KB to 5 MB for large reports & inline media.
alter table public.notes
  drop constraint if exists notes_body_length_check;

alter table public.notes
  add constraint notes_body_length_check check (char_length(body) <= 5000000) not valid;

alter table public.notes
  validate constraint notes_body_length_check;
