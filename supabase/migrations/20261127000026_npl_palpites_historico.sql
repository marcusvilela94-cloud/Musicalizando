-- =====================================================================
-- Musicalizando — 026: palpites por trecho e histórico das músicas tocadas.
-- Aplicar DEPOIS da 025. Pode rodar mais de uma vez.
--
--  1. "Quem sabe primeiro" (clássico, letra, continuar, obra, instrumentos):
--     cada vez que a música toca valem 2 palpites. Depois do 2º palpite que
--     não fecha a rodada, o EU SEI! trava para todos até tocar de novo
--     (Tocar / Repetir / Próximo trecho / Próximo verso) ou o dono tirar a
--     pausa ("Continuar"). npl_rounds.buzz_guesses conta os palpites desde o
--     último play. O bloqueio por tempo de quem errou segue como antes.
--     "Um time por vez", leilão e quizzes: nada muda.
--  2. npl_historico_tocadas: música tocada por fonte ("type:id"), para o
--     sorteio deixar por último as tocadas nos últimos 30 dias. Gravado
--     sozinho quando a rodada é revelada, para cada fonte de onde a música
--     veio (npl_track_origins, enviado por quem começa a partida). Registros
--     com mais de 30 dias são apagados.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Palpites por trecho
-- ---------------------------------------------------------------------
alter table public.npl_rounds add column if not exists buzz_guesses int not null default 0;

-- EU SEI! travado para todos (já foram os palpites deste trecho)?
create or replace function public.npl_buzz_gated(p_settings jsonb, p_round public.npl_rounds)
returns boolean
language sql immutable
set search_path = public
as $$
  select coalesce(p_settings->>'turnFormat', 'buzz') = 'buzz'
     and p_round.mode in ('classic', 'lyrics', 'continue', 'obra', 'stems')
     and not (coalesce(p_round.turn, '{}'::jsonb) ? 'team')
     and coalesce(p_round.buzz_guesses, 0) >= 2
$$;

-- um palpite decidido (errado, tempo esgotado ou acerto parcial) conta no trecho
create or replace function public.npl_count_guess()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.kind = 'turn' and old.status in ('open', 'doubt') and new.status in ('correct', 'wrong', 'timeout') then
    update public.npl_rounds r
       set buzz_guesses = r.buzz_guesses + 1
      from public.npl_rooms m
     where r.id = new.round_id and m.id = r.room_id
       and coalesce(m.settings->>'turnFormat', 'buzz') = 'buzz'
       and r.mode in ('classic', 'lyrics', 'continue', 'obra', 'stems')
       and not (coalesce(r.turn, '{}'::jsonb) ? 'team');
  end if;
  return null;
end $$;

drop trigger if exists npl_count_guess on public.npl_attempts;
create trigger npl_count_guess after update of status on public.npl_attempts
  for each row execute function public.npl_count_guess();

-- a música tocou de novo (play_seq andou): libera os palpites
create or replace function public.npl_reset_guesses_on_play()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.play_seq is distinct from old.play_seq then
    new.buzz_guesses := 0;
  end if;
  return new;
end $$;

drop trigger if exists npl_reset_guesses_on_play on public.npl_rounds;
create trigger npl_reset_guesses_on_play before update on public.npl_rounds
  for each row execute function public.npl_reset_guesses_on_play();

-- "Continuar" (fim da pausa): também libera
create or replace function public.npl_reset_guesses_on_resume()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.paused and not new.paused then
    update public.npl_rounds
       set buzz_guesses = 0
     where room_id = new.id and match_no = new.match_no and round_no = new.round_no and buzz_guesses <> 0;
  end if;
  return null;
end $$;

drop trigger if exists npl_reset_guesses_on_resume on public.npl_rooms;
create trigger npl_reset_guesses_on_resume after update of paused on public.npl_rooms
  for each row execute function public.npl_reset_guesses_on_resume();

create or replace function public.npl_buzz(p_code text, p_token text, p_round_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.npl_rooms := public.npl_lock_room(p_code);   -- trava a sala: toques entram em fila
  v_player public.npl_players := public.npl_player_by_token(v_room.id, p_token);
  v_round public.npl_rounds;
  v_att public.npl_attempts;
  v_now timestamptz;
  v_secs int;
  v_expired boolean;
  v_lock jsonb;
begin
  if v_player.team_id is null then return jsonb_build_object('ok', false, 'reason', 'no_team'); end if;

  v_expired := public.npl_expire_overdue(v_room);

  select * into v_round from public.npl_rounds
   where id = p_round_id and room_id = v_room.id and match_no = v_room.match_no and round_no = v_room.round_no
   for update;
  if not found then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'closed');
  end if;
  if v_round.mode in ('auction', 'quiz_choice') or v_round.turn ? 'team' then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason',
      case when v_round.mode = 'auction' then 'auction' when v_round.mode = 'quiz_choice' then 'choice' else 'turns' end);
  end if;
  if v_player.active_from_round > v_round.round_no then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'not_yet');
  end if;
  -- desempate: só os times empatados que ainda não erraram
  if public.npl_is_tiebreak(v_round)
     and not (public.npl_tiebreak_left(v_round) ? v_player.team_id::text) then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'tiebreak');
  end if;

  v_now := clock_timestamp();

  -- já existe tentativa em andamento: registra o toque atrasado (para mostrar a ordem)
  if v_round.status in ('answering', 'doubt') then
    select * into v_att from public.npl_attempts where id = v_round.current_attempt_id;
    if v_att.team_id = v_player.team_id then
      return jsonb_build_object('ok', false, 'reason', 'own_turn');
    end if;
    if v_now - v_att.created_at < interval '10 seconds' and not exists (
         select 1 from public.npl_attempts
          where parent_id = v_att.id and team_id = v_player.team_id) then
      insert into public.npl_attempts (room_id, round_id, team_id, player_id, kind, parent_id, status, created_at, stage)
      values (v_room.id, v_round.id, v_player.team_id, v_player.id, 'late', v_att.id, 'late', v_now, v_round.stage);
      perform public.npl_touch(v_room.id, 'late');
    end if;
    return jsonb_build_object('ok', false, 'reason', 'taken', 'team_id', v_att.team_id,
      'behind_ms', floor(extract(epoch from (v_now - v_att.created_at)) * 1000)::int);
  end if;

  if v_round.status <> 'playing' then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'closed');
  end if;
  if v_room.paused then return jsonb_build_object('ok', false, 'reason', 'paused'); end if;

  -- já foram os palpites deste trecho: espera a música tocar de novo
  if public.npl_buzz_gated(v_room.settings, v_round) then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'wait_play');
  end if;

  -- bloqueio depois de um erro (aguardando a música ou contagem correndo)
  v_lock := v_round.locks->v_player.team_id::text;
  if public.npl_lock_active(v_lock, v_now) then
    if v_expired then perform public.npl_touch(v_room.id, 'timeout'); end if;
    return jsonb_build_object('ok', false, 'reason', 'locked', 'until', v_lock->'until');
  end if;

  v_secs := coalesce((v_room.settings->>'answerSeconds')::int, 20);
  insert into public.npl_attempts (room_id, round_id, team_id, player_id, kind, status, created_at, deadline,
                                   stage, stage_points, ms_into_stage, steal)
  values (v_room.id, v_round.id, v_player.team_id, v_player.id, 'turn', 'open', v_now,
          case when v_secs > 0 then v_now + make_interval(secs => v_secs) end,
          v_round.stage, public.npl_round_points(v_round),
          greatest(0, floor(extract(epoch from (v_now - coalesce(v_round.stage_started_at, v_now))) * 1000))::int,
          v_round.had_error)
  returning * into v_att;

  update public.npl_rounds set status = 'answering', current_attempt_id = v_att.id where id = v_round.id;
  perform public.npl_touch(v_room.id, 'buzz', jsonb_build_object('team_id', v_att.team_id, 'attempt_id', v_att.id));
  return jsonb_build_object('ok', true, 'attempt_id', v_att.id, 'deadline', v_att.deadline, 'team_id', v_att.team_id);
end $$;


-- ---------------------------------------------------------------------
-- 2. Histórico das músicas tocadas (por fonte)
-- ---------------------------------------------------------------------
-- playlist_id = fonte da sala no formato "type:id" (ex.: "playlist:1111141961", "artist:27")
create table if not exists public.npl_historico_tocadas (
  playlist_id text not null check (playlist_id ~ '^(preset|playlist|artist|cache|collection):[A-Za-z0-9_-]{1,64}$'),
  track_id    bigint not null,
  tocada_em   timestamptz not null default now(),
  primary key (playlist_id, track_id)
);
create index if not exists npl_historico_tocadas_em on public.npl_historico_tocadas (tocada_em);
alter table public.npl_historico_tocadas enable row level security;
revoke all on public.npl_historico_tocadas from anon, authenticated;

-- De quais fontes da sala veio cada música sorteada (enviado ao começar a partida)
create table if not exists public.npl_track_origins (
  room_id   uuid not null references public.npl_rooms(id) on delete cascade,
  deezer_id bigint not null,
  playlists text[] not null,
  primary key (room_id, deezer_id)
);
alter table public.npl_track_origins enable row level security;
revoke all on public.npl_track_origins from anon, authenticated;

create or replace function public.npl_historico_limpar()
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.npl_historico_tocadas where tocada_em < now() - interval '30 days'
$$;

-- p_items = [{deezer_id, playlists: ["type:id", ...]}, ...] (substitui o da partida anterior)
create or replace function public.npl_origins_set(p_code text, p_owner_token text, p_items jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.npl_rooms := public.npl_lock_room(p_code);
  v_n int;
begin
  perform public.npl_require_owner(v_room, p_owner_token);
  delete from public.npl_track_origins where room_id = v_room.id;
  if jsonb_typeof(p_items) <> 'array' then return 0; end if;
  insert into public.npl_track_origins (room_id, deezer_id, playlists)
  select v_room.id, q.id, q.keys
    from (select (e->>'deezer_id')::bigint as id,
                 array(select distinct k from jsonb_array_elements_text(
                         case when jsonb_typeof(e->'playlists') = 'array' then e->'playlists' else '[]'::jsonb end) as k
                        where k ~ '^(preset|playlist|artist|cache|collection):[A-Za-z0-9_-]{1,64}$'
                        limit 12) as keys
            from jsonb_array_elements(p_items) with ordinality as x(e, n)
           where n <= 800 and coalesce(e->>'deezer_id', '') ~ '^\d{1,15}$') q
   where cardinality(q.keys) > 0
  on conflict (room_id, deezer_id) do update set playlists = excluded.playlists;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- Rodada revelada: a música entra no histórico de cada fonte de onde veio
create or replace function public.npl_historico_on_reveal()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'revealed' and old.status not in ('revealed', 'scoreboard')
     and (new.play_seq > 0 or not new.skipped) then
    perform public.npl_historico_limpar();
    insert into public.npl_historico_tocadas as h (playlist_id, track_id, tocada_em)
    select distinct k, t.deezer_id, now()
      from public.npl_tracks t
      join public.npl_track_origins o on o.room_id = t.room_id and o.deezer_id = t.deezer_id
     cross join lateral unnest(o.playlists) as k
     where t.room_id = new.room_id and t.match_no = new.match_no and t.position = new.round_no
    on conflict (playlist_id, track_id) do update set tocada_em = excluded.tocada_em;
  end if;
  return null;
end $$;

drop trigger if exists npl_historico_on_reveal on public.npl_rounds;
create trigger npl_historico_on_reveal after update of status on public.npl_rounds
  for each row execute function public.npl_historico_on_reveal();

-- Tocadas nos últimos 30 dias nessas fontes (o sorteio as deixa por último)
create or replace function public.npl_historico_recentes(p_playlists text[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.npl_historico_limpar();
  return coalesce((select jsonb_agg(jsonb_build_object('p', h.playlist_id, 't', h.track_id, 'at', h.tocada_em))
                     from public.npl_historico_tocadas h
                    where h.playlist_id = any ((coalesce(p_playlists, '{}'::text[]))[1:12])), '[]'::jsonb);
end $$;

-- "Zerar histórico desta playlist" (configurações da sala)
create or replace function public.npl_historico_zerar(p_code text, p_owner_token text, p_playlist text)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room public.npl_rooms := public.npl_lock_room(p_code);
  v_n int;
begin
  perform public.npl_require_owner(v_room, p_owner_token);
  delete from public.npl_historico_tocadas where playlist_id = left(coalesce(p_playlist, ''), 80);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke execute on function
  public.npl_buzz_gated(jsonb, public.npl_rounds),
  public.npl_count_guess(),
  public.npl_reset_guesses_on_play(),
  public.npl_reset_guesses_on_resume(),
  public.npl_historico_limpar(),
  public.npl_historico_on_reveal()
  from public, anon, authenticated;

notify pgrst, 'reload schema';
